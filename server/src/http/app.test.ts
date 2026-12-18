import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VM_LIMITS } from '../limits.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { VmCatalog } from '../vm/catalog.ts';
import { FakeVm } from '../vm/fake.ts';
import { type TestApp, del, makeApp, signedIn } from './test-helpers.ts';

describe('health', () => {
  let t: TestApp;

  beforeEach(() => {
    t = makeApp();
  });

  afterEach(async () => {
    await t.close();
  });

  it('answers without a session', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: '0.1.0' });
  });
});

describe('the VMs of the app', () => {
  const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
  let t: TestApp;
  let db: DatabaseSync;
  let fake: FakeVm;
  let vms: VmStore;

  /** The app with `vm` (the catalog over the stand-in of libvirt) and, when given, its own vmPresent. */
  async function open(vmPresent?: (uuid: string) => Promise<boolean>): Promise<string> {
    const holder = {} as { catalog: VmCatalog; vms: VmStore };
    t = makeApp({ vm: holder, ...(vmPresent === undefined ? {} : { vmPresent }) });
    db = openDatabase(t.configDir);
    const items = new ItemStore(db);
    vms = new VmStore(db, items, new AreaStore(db), new SettingsStore(db));
    fake = new FakeVm({
      vms: [{ uuid: U1, name: 'Windows 11', state: 'running', xml: `<domain type='kvm'><name>Windows 11</name><uuid>${U1}</uuid></domain>` }],
      serverRoot: path.join(path.dirname(t.dataRoot), 'server'),
    });
    holder.vms = vms;
    holder.catalog = new VmCatalog({
      engine: fake, vms, items, pairs: new PairStore(db), targets: new TargetStore(db), dataRoot: t.dataRoot, marked: () => [],
      limits: { ...VM_LIMITS, listWaitMs: 1_000, virshCallMs: 1_000, listCacheMs: 0, descriptionCacheMs: 0 }, legacyMount: false,
    });
    return signedIn(t.app);
  }

  /** A switched-on row of Windows 11. */
  function switchedOn(): string {
    const row = vms.ensureItem(U1, 'Windows 11');
    t.items.update(row.id, { enabled: true });
    return row.id;
  }

  afterEach(async () => {
    db.close();
    await t.close();
  });

  it('the removal asks the catalog whether libvirt still has a switched-on VM', async () => {
    const cookie = await open();
    const id = switchedOn();
    const there = await del(t.app, `/api/items/${id}`, cookie);
    expect([there.statusCode, there.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'enabled' } }]);
    fake.setAccess('no_access');
    const unknown = await del(t.app, `/api/items/${id}`, cookie);
    expect([unknown.statusCode, unknown.json()]).toEqual([503, { error: { code: 'libvirt_unreachable' } }]);
    expect(t.items.get(id)).not.toBeNull();
    fake.setAccess('ok');
    fake.set(U1, 'gone');
    expect((await del(t.app, `/api/items/${id}`, cookie)).statusCode).toBe(204);
    expect(t.items.get(id)).toBeNull();
  });

  it('a vmPresent of the deps wins over the catalog', async () => {
    const cookie = await open(async () => false);
    const id = switchedOn();
    expect((await del(t.app, `/api/items/${id}`, cookie)).statusCode).toBe(204);
  });
});
