import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OverviewArea, OverviewItem, VmFacts } from '../api-types.ts';
import { VM_LIMITS } from '../limits.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { VmCatalog } from '../vm/catalog.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { type TestApp, get, makeApp, patch, post, signedIn } from './test-helpers.ts';

const SECRET = 'ub-test-geheim-1';
/** Windows 11 */
const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
/** Ubuntu Server */
const U2 = '7b2e9d14-0a6c-4f38-b5d1-2c8e4a6f3d02';
/** Stur, a VM that exists only until the next restart of the VM service */
const U3 = 'c4d8e6a0-1b3f-4a79-8e5c-9d0b2f7a6e03';

let t: TestApp;
let app: FastifyInstance;
let cookie: string;
/** A second connection to the app's database, for the VM store and the catalog. */
let db: DatabaseSync;
let vms: VmStore;
let fake: FakeVm;
let catalog: VmCatalog;
let home: Target;
let far: Target;

/** A description as libvirt writes it, with a disk file below dataRoot and a password that must never leave. */
function xml(uuid: string, name: string): string {
  const file = path.join(t.dataRoot, 'user', 'domains', name, 'vdisk1.img');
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

function vm(uuid: string, name: string, over: Partial<FakeVmInit> = {}): FakeVmInit {
  return { uuid, name, state: 'running', xml: xml(uuid, name), ...over };
}

/**
 * The app with the VMs Windows 11, Ubuntu Server and the transient Stur in the stand-in of libvirt, a local target and
 * one over the internet. The catalog reads afresh on every look (no cache), so a change of the stand-in shows at once.
 */
beforeEach(async () => {
  const holder = {} as { catalog: VmCatalog; vms: VmStore };
  t = makeApp({ vm: holder });
  app = t.app;
  cookie = await signedIn(app);
  db = openDatabase(t.configDir);
  const items = new ItemStore(db);
  vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db));
  fake = new FakeVm({
    vms: [vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server', { state: 'shut off' }), vm(U3, 'Stur', { persistent: false })],
    serverRoot: path.join(path.dirname(t.dataRoot), 'server'),
  });
  catalog = new VmCatalog({
    engine: fake, vms, items, pairs: new PairStore(db), targets: new TargetStore(db), dataRoot: t.dataRoot, marked: () => [],
    limits: { ...VM_LIMITS, listWaitMs: 2_000, virshCallMs: 2_000, listCacheMs: 0, descriptionCacheMs: 0 }, legacyMount: false,
  });
  holder.catalog = catalog;
  holder.vms = vms;
  const location = path.join(t.dataRoot, 'disk1', 'Lokale Platte');
  fs.mkdirSync(location, { recursive: true });
  home = t.targets.add({ name: 'Lokale Platte', kind: 'local', location, repoId: 'l'.repeat(64) });
  far = t.targets.add({ name: 'Storage', kind: 'sftp', repoId: 's'.repeat(64), uploadLimitMbit: null });
  t.areas.setDefaultTargets('vms', [home.id, far.id]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await t.close();
});

const patchVm = (uuid: string, body: object): Promise<LightMyRequestResponse> => patch(app, `/api/vms/${uuid}`, body, cookie);

async function vmArea(): Promise<OverviewArea> {
  const res = await get(app, '/api/overview', cookie);
  expect(res.statusCode).toBe(200);
  return (res.json() as { areas: OverviewArea[] }).areas[2]!;
}

async function shown(uuid: string): Promise<OverviewItem & { vm: VmFacts }> {
  return (await vmArea()).items.find((item) => item.vm?.uuid === uuid) as OverviewItem & { vm: VmFacts };
}

/** A row of the VM that ticks the targets, switched on or off. */
function row(uuid: string, name: string, targetIds: string[], enabled = false) {
  const made = vms.ensureItem(uuid, name);
  return t.items.update(made.id, { enabled, targetIds });
}

/** A state of the VM in the target. */
function stateIn(itemId: string, target: Target): void {
  t.pairs.ensure(itemId, target.id);
  t.pairs.update(itemId, target.id, { lastResult: 'ok', lastSuccessAt: '2026-12-04T03:00:00.000Z', lastDurationSeconds: 1_000 });
}

const refused = (code: string, field?: string) => ({ error: field === undefined ? { code } : { code, field } });

describe('PATCH /api/vms/:uuid', () => {
  it('switching on without confirmed is 409 vm_confirm with estimates', async () => {
    const res = await patchVm(U1, { enabled: true });
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: { code: string; estimates: { targetId: string; remote: boolean }[] } };
    // One estimate, the source's (the target in the house), as the catalog estimates it.
    expect(body).toEqual({ error: { code: 'vm_confirm', estimates: catalog.estimates(U1, [home.id]) } });
    expect(body.error.estimates.map((one) => [one.targetId, one.remote])).toEqual([[home.id, false]]);
    // Refused: no row.
    expect(vms.byUuid(U1)).toBeNull();

    // A row that is off asks for its source, also one with a state in it.
    const made = row(U1, 'Windows 11', [home.id, far.id]);
    stateIn(made.id, home);
    const again = await patchVm(U1, { enabled: true, shutdownWaitSeconds: 600 });
    expect(again.statusCode).toBe(409);
    expect((again.json() as typeof body).error.estimates.map((one) => one.targetId)).toEqual([home.id]);
    expect(t.items.get(made.id)!.enabled).toBe(false);
    expect(vms.settings(made.id).shutdownWaitSeconds).toBe(300);
  });

  it('PATCH of a VM without a row asks vm_confirm with the estimate of the preselected source', async () => {
    // The stored preselection is the house first; the one VM that is switched on ticks only the far target.
    row(U2, 'Ubuntu Server', [far.id], true);
    const res = await patchVm(U1, { enabled: true });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'vm_confirm', estimates: catalog.estimates(U1, [far.id]) } });
    expect(vms.byUuid(U1)).toBeNull();
  });

  it("switching on asks with one estimate, the source's", async () => {
    t.areas.setDefaultTargets('vms', [far.id, home.id]);
    const res = await patchVm(U1, { enabled: true });
    expect(res.statusCode).toBe(409);
    const estimates = (res.json() as { error: { estimates: { targetId: string }[] } }).error.estimates;
    expect(estimates.map((one) => one.targetId)).toEqual([home.id]);
  });

  it('ticking a further target while the source stays: no 409', async () => {
    const made = row(U1, 'Windows 11', [home.id], true);
    const res = await patchVm(U1, { targetIds: [home.id, far.id] });
    expect(res.statusCode).toBe(200);
    expect(t.items.get(made.id)!.targetIds).toEqual([home.id, far.id]);
  });

  it('a new source without a complete state asks with its estimate', async () => {
    const made = row(U1, 'Windows 11', [home.id, far.id], true);
    const res = await patchVm(U1, { targetIds: [far.id] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'vm_confirm', estimates: catalog.estimates(U1, [far.id]) } });
    expect((res.json() as { error: { estimates: unknown[] } }).error.estimates).toHaveLength(1);
    expect(t.items.get(made.id)!.targetIds).toEqual([home.id, far.id]);
  });

  it('without a target: no question', async () => {
    t.areas.setDefaultTargets('vms', []);
    const res = await patchVm(U1, { enabled: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, targetIds: [] });
  });

  it('with confirmed it is on', async () => {
    const res = await patchVm(U1, { enabled: true, confirmed: true });
    expect(res.statusCode).toBe(200);
    const made = vms.byUuid(U1)!;
    expect(made).not.toBeNull();
    expect(res.json()).toMatchObject({
      id: made.id, name: 'Windows 11', enabled: true, path: null, targetIds: [home.id, far.id],
      vm: { uuid: U1, state: 'running', configured: true, isNew: false, shutdownWaitSeconds: 300, forceOff: false },
    });
    expect(t.items.get(made.id)!.enabled).toBe(true);
    // Already on: switching on again does not ask.
    expect((await patchVm(U1, { enabled: true })).statusCode).toBe(200);
    // Switching off never asks.
    const off = await patchVm(U1, { enabled: false, forceOff: true });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ enabled: false, vm: { forceOff: true } });
  });

  it('a new source without a state asks; one with a state does not', async () => {
    const made = row(U1, 'Windows 11', [home.id], true);
    // A further target is only a copy: no question while the source stays.
    expect((await patchVm(U1, { targetIds: [home.id, far.id] })).statusCode).toBe(200);
    expect((await patchVm(U1, { targetIds: [home.id] })).statusCode).toBe(200);
    const res = await patchVm(U1, { targetIds: [far.id] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'vm_confirm', estimates: catalog.estimates(U1, [far.id]) } });
    expect(t.items.get(made.id)!.targetIds).toEqual([home.id]);

    stateIn(made.id, far);
    const ok = await patchVm(U1, { targetIds: [far.id] });
    expect(ok.statusCode).toBe(200);
    expect(t.items.get(made.id)!.targetIds).toEqual([far.id]);
    // Back to the house: its pair has no state yet, so the new source asks; with a state it does not.
    expect((await patchVm(U1, { targetIds: [home.id, far.id] })).statusCode).toBe(409);
    stateIn(made.id, home);
    expect((await patchVm(U1, { targetIds: [home.id, far.id] })).statusCode).toBe(200);
    expect(t.items.get(made.id)!.targetIds).toEqual([home.id, far.id]);
    // Taking a target away never asks.
    expect((await patchVm(U1, { targetIds: [far.id] })).statusCode).toBe(200);
    // With the word of the owner a target without a state is ticked.
    t.pairs.remove(made.id, far.id);
    const back = await patchVm(U1, { targetIds: [far.id, home.id], confirmed: true });
    expect(back.statusCode).toBe(200);
  });

  it('a VM without a row that keeps the targets ticked beforehand gets its row without asking, switched off', async () => {
    const res = await patchVm(U2, { targetIds: [home.id, far.id], retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: false, retention: { daily: 3, weekly: 2, monthly: 1 }, vm: { uuid: U2, configured: true } });
    // A new source of a VM without a row asks (the target in the house was the source before).
    t.areas.setDefaultTargets('vms', [home.id]);
    const ask = await patchVm(U1, { targetIds: [far.id] });
    expect(ask.json()).toEqual({ error: { code: 'vm_confirm', estimates: catalog.estimates(U1, [far.id]) } });
    expect(vms.byUuid(U1)).toBeNull();
  });

  it('wait outside 60..3600 is invalid_input', async () => {
    for (const wait of [59, 3_601, 60.5, '300', null, -1]) {
      const res = await patchVm(U1, { shutdownWaitSeconds: wait });
      expect([res.statusCode, res.json()]).toEqual([400, refused('invalid_input', 'shutdownWaitSeconds')]);
    }
    expect(vms.byUuid(U1)).toBeNull();
    const low = await patchVm(U1, { shutdownWaitSeconds: 60 });
    expect(low.json()).toMatchObject({ vm: { shutdownWaitSeconds: 60 } });
    const high = await patchVm(U1, { shutdownWaitSeconds: 3_600 });
    expect(high.json()).toMatchObject({ vm: { shutdownWaitSeconds: 3_600 } });
    expect(vms.settings(vms.byUuid(U1)!.id).shutdownWaitSeconds).toBe(3_600);
  });

  it('a transient VM is invalid_input', async () => {
    for (const body of [{ enabled: false }, { enabled: true, confirmed: true }, { shutdownWaitSeconds: 120 }]) {
      const res = await patchVm(U3, body);
      expect([res.statusCode, res.json()]).toEqual([400, refused('invalid_input', 'uuid')]);
    }
    expect(vms.byUuid(U3)).toBeNull();
    // In the overview it stands without a row (the page shows it without a switch).
    expect(await shown(U3)).toMatchObject({ id: `vm:${U3}`, enabled: false, vm: { persistent: false, configured: false } });
  });

  it('refuses a text that is no UUID, a body that names nothing or names it wrong, and a VM libvirt does not have', async () => {
    const cases: [string, object, number, object][] = [
      ['kein-uuid', { enabled: false }, 400, refused('invalid_input', 'uuid')],
      ['3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c0', { enabled: false }, 400, refused('invalid_input', 'uuid')],
      [U1, {}, 400, refused('invalid_input')],
      [U1, { confirmed: true }, 400, refused('invalid_input')],
      [U1, { enabled: 'ja' }, 400, refused('invalid_input', 'enabled')],
      [U1, { forceOff: 1 }, 400, refused('invalid_input', 'forceOff')],
      [U1, { targetIds: ['gibt-es-nicht'] }, 400, refused('invalid_input', 'targetIds')],
      [U1, { targetIds: [home.id, home.id] }, 400, refused('invalid_input', 'targetIds')],
      [U1, { targetIds: [] }, 400, refused('invalid_input', 'targetIds')],
      [U1, { retention: { daily: -1 } }, 400, refused('invalid_input', 'retention')],
      [U1, { enabled: true, confirmed: false }, 400, refused('invalid_input', 'confirmed')],
      ['0a1b2c3d-0000-4000-8000-000000000009', { enabled: false }, 404, refused('not_found')],
    ];
    for (const [uuid, body, status, answer] of cases) {
      const res = await patchVm(uuid, body);
      expect([uuid, body, res.statusCode, res.json()]).toEqual([uuid, body, status, answer]);
    }
    expect(t.items.list('vms')).toEqual([]);
    // Upper case is the same UUID.
    expect((await patchVm(U1.toUpperCase(), { forceOff: true })).statusCode).toBe(200);
    expect(vms.byUuid(U1)).not.toBeNull();
  });

  it('libvirt not answering: no row is made, and nothing that needs an estimate is changed', async () => {
    fake.setAccess('unreachable');
    expect([(await patchVm(U1, { forceOff: true })).statusCode, (await patchVm(U1, { forceOff: true })).json()])
      .toEqual([503, refused('libvirt_unreachable')]);
    expect(vms.byUuid(U1)).toBeNull();

    const made = row(U1, 'Windows 11', [home.id]);
    const on = await patchVm(U1, { enabled: true });
    expect([on.statusCode, on.json()]).toEqual([503, refused('libvirt_unreachable')]);
    const ticked = await patchVm(U1, { targetIds: [far.id] });
    expect([ticked.statusCode, ticked.json()]).toEqual([503, refused('libvirt_unreachable')]);
    expect(t.items.get(made.id)).toMatchObject({ enabled: false, targetIds: [home.id] });
    // What needs no estimate goes through on the row; the overview shows the stored row as unknown.
    const wait = await patchVm(U1, { shutdownWaitSeconds: 900 });
    expect(wait.statusCode).toBe(200);
    expect(wait.json()).toMatchObject({ id: made.id, vm: { state: 'unknown', shutdownWaitSeconds: 900 } });
    // With the owner's word given already, switching on needs no estimate either.
    expect((await patchVm(U1, { enabled: true, confirmed: true })).statusCode).toBe(200);
  });

  it('a row whose VM is gone can still be set', async () => {
    const made = row(U2, 'Ubuntu Server', [home.id], true);
    fake.set(U2, 'gone');
    const res = await patchVm(U2, { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: made.id, enabled: false, vm: { state: 'gone' } });
  });

  describe('hidden', () => {
    it.each([1, 'true', null, {}])('hidden %j is invalid_input hidden', async (value) => {
      const res = await patchVm(U2, { hidden: value });
      expect([res.statusCode, res.json()]).toEqual([400, refused('invalid_input', 'hidden')]);
    });

    it('hides a switched-off VM by its UUID without making a row, and shows it again', async () => {
      const res = await patchVm(U2, { hidden: true });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ vm: { uuid: U2, hidden: true } });
      expect(t.settings.get('vms_hidden')).toBe(JSON.stringify([U2]));
      expect(vms.byUuid(U2)).toBeNull();
      expect(vms.seenUuids()).toContain(U2);
      expect((await shown(U2)).vm.hidden).toBe(true);
      expect((await shown(U1)).vm.hidden).toBe(false);
      const back = await patchVm(U2.toUpperCase(), { hidden: false });
      expect(back.statusCode).toBe(200);
      expect(back.json()).toMatchObject({ vm: { hidden: false } });
      expect(t.settings.get('vms_hidden')).toBe('[]');
    });

    it('refuses to hide a switched-on VM, also in the same request', async () => {
      row(U1, 'Windows 11', [home.id], true);
      expect([(await patchVm(U1, { hidden: true })).statusCode, (await patchVm(U1, { hidden: true })).json()])
        .toEqual([400, refused('invalid_input', 'hidden')]);
      const both = await patchVm(U2, { enabled: true, hidden: true, confirmed: true });
      expect(both.json()).toEqual(refused('invalid_input', 'hidden'));
      expect(vms.byUuid(U2)).toBeNull();
      expect(t.settings.get('vms_hidden')).toBeNull();
    });

    it('switching a hidden VM on takes it out of the list, so that it shows when it is off again', async () => {
      await patchVm(U2, { hidden: true });
      const on = await patchVm(U2, { enabled: true, confirmed: true });
      expect(on.statusCode).toBe(200);
      expect(on.json()).toMatchObject({ vm: { hidden: false } });
      expect(t.settings.get('vms_hidden')).toBe('[]');
      expect((await patchVm(U2, { enabled: false })).json()).toMatchObject({ vm: { hidden: false } });
    });

    it('a transient VM, an unknown one and a missing libvirt are refused; nothing is stored', async () => {
      expect((await patchVm(U3, { hidden: true })).json()).toEqual(refused('invalid_input', 'uuid'));
      const unknown = await patchVm('0a1b2c3d-0000-4000-8000-000000000009', { hidden: true });
      expect([unknown.statusCode, unknown.json()]).toEqual([404, refused('not_found')]);
      fake.setAccess('unreachable');
      const down = await patchVm(U1, { hidden: true });
      expect([down.statusCode, down.json()]).toEqual([503, refused('libvirt_unreachable')]);
      expect(t.settings.get('vms_hidden')).toBeNull();
    });

    it('writing drops UUIDs libvirt no longer has', async () => {
      t.settings.set('vms_hidden', JSON.stringify(['0a1b2c3d-0000-4000-8000-000000000009']));
      expect((await patchVm(U2, { hidden: true })).statusCode).toBe(200);
      expect(t.settings.get('vms_hidden')).toBe(JSON.stringify([U2]));
    });
  });
});

describe('POST /api/vms/:uuid/restore-done', () => {
  it('restore-done with the wrong name is invalid_input; with the right one clears', async () => {
    const made = row(U1, 'Windows 11', [home.id], true);
    vms.markRestoreIncomplete(made.id, '2026-12-04T09:00:00.000Z');
    for (const confirmName of ['windows 11', 'Windows 11 ', '', 42]) {
      const res = await post(app, `/api/vms/${U1}/restore-done`, { confirmName }, cookie);
      expect([res.statusCode, res.json()]).toEqual([400, refused('invalid_input', 'confirmName')]);
    }
    expect(vms.settings(made.id).restoreIncompleteAt).toBe('2026-12-04T09:00:00.000Z');
    expect(await shown(U1)).toMatchObject({ vm: { restoreIncompleteAt: '2026-12-04T09:00:00.000Z' } });

    const done = await post(app, `/api/vms/${U1}/restore-done`, { confirmName: 'Windows 11' }, cookie);
    expect(done.statusCode).toBe(204);
    expect(vms.settings(made.id).restoreIncompleteAt).toBeNull();
    expect(await shown(U1)).toMatchObject({ vm: { restoreIncompleteAt: null } });
  });

  it('refuses a text that is no UUID and a VM without a row', async () => {
    const bad = await post(app, '/api/vms/kein-uuid/restore-done', { confirmName: 'Windows 11' }, cookie);
    expect([bad.statusCode, bad.json()]).toEqual([400, refused('invalid_input', 'uuid')]);
    const none = await post(app, `/api/vms/${U1}/restore-done`, { confirmName: 'Windows 11' }, cookie);
    expect([none.statusCode, none.json()]).toEqual([404, refused('not_found')]);
    expect(vms.byUuid(U1)).toBeNull();
  });
});

describe('POST /api/vms/seen', () => {
  it('seen hides neu', async () => {
    // Windows 11 was there at the first look; the two others came later.
    vms.addSeen([U1]);
    let area = await vmArea();
    expect(area.vms).toEqual({ access: 'ok', intro: true, newNames: ['Stur', 'Ubuntu Server'], legacyMount: false });
    expect((await shown(U2)).vm.isNew).toBe(true);
    const res = await post(app, '/api/vms/seen', { uuids: [U2] }, cookie);
    expect(res.statusCode).toBe(204);
    area = await vmArea();
    expect(area.vms!.newNames).toEqual(['Stur']);
    expect((await shown(U2)).vm.isNew).toBe(false);
    expect(t.items.list('vms')).toEqual([]);

    // „Ausblenden" of the introduction.
    expect((await post(app, '/api/vms/seen', { uuids: [], intro: true }, cookie)).statusCode).toBe(204);
    expect((await vmArea()).vms!.intro).toBe(false);
  });

  it('refuses what is no list of UUIDs, and an intro that is not true', async () => {
    for (const body of [{}, { uuids: 'x' }, { uuids: ['kein-uuid'] }, { uuids: [U1, 7] }, { uuids: Array(1001).fill(U1) }]) {
      const res = await post(app, '/api/vms/seen', body, cookie);
      expect([res.statusCode, res.json()]).toEqual([400, refused('invalid_input', 'uuids')]);
    }
    const intro = await post(app, '/api/vms/seen', { uuids: [], intro: false }, cookie);
    expect([intro.statusCode, intro.json()]).toEqual([400, refused('invalid_input', 'intro')]);
    expect(vms.seenUuids()).toEqual([]);
  });
});

describe('the VMs in the overview through the app', () => {
  it('lists every VM, with and without a row, and the gone rows', async () => {
    const made = row(U2, 'Ubuntu Server', [home.id], true);
    const gone = vms.ensureItem('0a1b2c3d-0000-4000-8000-000000000001', 'Alt');
    const area = await vmArea();
    expect(area.items.map((item) => [item.name, item.id, item.vm!.state])).toEqual([
      ['Stur', `vm:${U3}`, 'running'], ['Ubuntu Server', made.id, 'off'], ['Windows 11', `vm:${U1}`, 'running'], ['Alt', gone.id, 'gone'],
    ]);
    expect(area.targets.map((target) => target.id)).toEqual([home.id]);
    // One VM is switched on and ticks only the house: that is what a new VM ticks (the stored list is only the fallback).
    expect(area.defaultTargetIds).toEqual([home.id]);
  });
});

describe('without the VMs in the app', () => {
  it('every route of the VMs is 503 libvirt_unreachable', async () => {
    const plain = makeApp();
    try {
      const plainCookie = await signedIn(plain.app);
      const answers = [
        await patch(plain.app, `/api/vms/${U1}`, { enabled: false }, plainCookie),
        await post(plain.app, '/api/vms/seen', { uuids: [U1] }, plainCookie),
        await post(plain.app, `/api/vms/${U1}/restore-done`, { confirmName: 'Windows 11' }, plainCookie),
      ];
      for (const res of answers) expect([res.statusCode, res.json()]).toEqual([503, refused('libvirt_unreachable')]);
    } finally {
      await plain.close();
    }
  });
});

describe('secrets', () => {
  it('no secret in the overview or any vm route', async () => {
    // libvirt hands out the description WITH the password, as if it had been read with them: the catalog's plans then
    // hold it, and still no answer may.
    const full = new Map([[U1, xml(U1, 'Windows 11')], [U2, xml(U2, 'Ubuntu Server')], [U3, xml(U3, 'Stur')]]);
    vi.spyOn(fake, 'describe').mockImplementation(async (uuid) => full.get(uuid)!);
    vms.addSeen([U1]);
    const look = await catalog.look();
    expect(JSON.stringify(look.vms.map((entry) => entry.plan))).toContain(SECRET);

    const answers: LightMyRequestResponse[] = [];
    answers.push(await get(app, '/api/overview', cookie));
    answers.push(await patchVm(U1, { enabled: true }));
    answers.push(await patchVm(U1, { enabled: true, confirmed: true, shutdownWaitSeconds: 120, forceOff: true }));
    answers.push(await patchVm(U1, { targetIds: [home.id] }));
    answers.push(await patchVm(U3, { enabled: true }));
    answers.push(await patchVm(U1, { shutdownWaitSeconds: 1 }));
    answers.push(await post(app, '/api/vms/seen', { uuids: [U2] }, cookie));
    vms.markRestoreIncomplete(vms.byUuid(U1)!.id, '2026-12-04T09:00:00.000Z');
    answers.push(await post(app, `/api/vms/${U1}/restore-done`, { confirmName: 'falsch' }, cookie));
    answers.push(await post(app, `/api/vms/${U1}/restore-done`, { confirmName: 'Windows 11' }, cookie));
    fake.set(U2, 'gone');
    answers.push(await get(app, '/api/overview', cookie));
    fake.setAccess('no_access');
    answers.push(await patchVm(U2, { enabled: true }));
    answers.push(await get(app, '/api/overview', cookie));
    expect(answers.map((res) => res.statusCode)).toEqual([200, 409, 200, 200, 400, 400, 204, 400, 204, 200, 503, 200]);
    for (const res of answers) expect(res.body).not.toContain(SECRET);
    expect(t.lines.join('\n')).not.toContain(SECRET);
  });
});
