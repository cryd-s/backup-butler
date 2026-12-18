import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunEvents } from '../runs/events.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore } from '../store/targets.ts';
import type { OverviewProvider } from './provider.ts';
import { createRealOverview } from './real.ts';
import { legacySetState } from '../store/legacy-state.test-helper.ts';

/** What the status says besides health, times and sizes when nothing is under way and nothing is wrong. */
const NO_NEWS = {
  nextBackupTarget: null, nextBackupAreas: null, reasons: [], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: null, firstUpload: null, yieldNote: null,
};

const now = new Date('2026-12-01T12:00:00Z');

let dir: string;
let db: DatabaseSync;
let shares: string;
let items: ItemStore;
let areas: LegacyAreaStore;
let targets: TargetStore;
let events: RunEvents;
let real: OverviewProvider;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-provider-'));
  db = openDatabase(path.join(dir, 'config'));
  shares = path.join(dir, 'mnt', 'user');
  fs.mkdirSync(shares, { recursive: true });
  items = new ItemStore(db);
  areas = new LegacyAreaStore(db);
  targets = new TargetStore(db);
  events = new RunEvents();
  real = createRealOverview({ items, areas, targets, pairs: new PairStore(db), settings: new SettingsStore(db), events, sharesRoot: shares });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The sample share Dokumente of the demo, added with Downloads deselected. */
function dokumente() {
  const ref = path.join(shares, 'Dokumente');
  for (const sub of ['Vertr\u00e4ge', 'Steuer', 'Scans', 'Downloads']) fs.mkdirSync(path.join(ref, sub), { recursive: true });
  return items.addFolder(ref, ['Downloads']);
}

describe('overview providers', () => {
  it('is empty without demo', async () => {
    const o = await real.getOverview(now);
    expect(o.areas.map((a) => a.kind)).toEqual(['folders', 'docker', 'vms']);
    expect(o.areas.every((a) => a.items.length === 0 && a.targets.length === 0)).toBe(true);
    expect(o.status).toEqual({ ...NO_NEWS, health: 'idle', idleNote: 'nothing_on', lastBackupAt: null, nextBackupAt: null, protectedBytes: 0, targetCount: 0, hasTargets: false });
    expect(o.running).toBeNull();
  });

  // The demo has no provider of its own any more (task 24): its folders, containers and VMs are the real overview's,
  // with the stand-ins of Docker and libvirt; main.test.ts shows the demo's areas as main builds them.
  it('has no fixed rows: without stand-ins every area is empty', async () => {
    const o = await real.getOverview(now);
    expect(o.areas.map((a) => a.items.map((i) => i.name))).toEqual([[], [], []]);
  });

  it('shows the real folders', async () => {
    const docs = dokumente();
    const o = await real.getOverview(now);
    expect(o.areas[0]).toEqual({
      kind: 'folders',
      targets: [], sameTargets: true, defaultTargetIds: [],
      items: [{
        id: docs.id, name: 'Dokumente', enabled: true, subfolders: { selected: 3, total: 4 }, sizeBytes: null,
        lastBackupAt: null, lastDurationSeconds: null, path: docs.ref, excludedPaths: [], sourceMissing: false,
        lastWarning: null, targetIds: [], pairs: [], formerTargets: [], retention: null,
      }],
    });
  });

  it('counts nothing that is not there, neither in the state nor in the targets', async () => {
    const o = await real.getOverview(now);
    expect(o.status).toEqual({ ...NO_NEWS, health: 'idle', idleNote: 'nothing_on', lastBackupAt: null, nextBackupAt: null, protectedBytes: 0, targetCount: 0, hasTargets: false });
  });

  it('adds up only what is really protected', async () => {
    const docs = dokumente();
    // Schema 5 keeps the state with the pair of the area's target: the target comes first.
    const disk = targets.add({ name: 'Ziel', kind: 'local', location: path.join(dir, 'mnt', 'ziel'), repoId: 'z'.repeat(64) });
    areas.setTargets('folders', [disk.id]);
    legacySetState(items, docs.id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', lastDurationSeconds: 100, lastSizeBytes: 48_000_000_000 });
    const o = await real.getOverview(now);
    expect(o.status).toEqual({
      ...NO_NEWS, health: 'ok', lastBackupAt: '2026-12-01T03:00:00.000Z', nextBackupAt: null, protectedBytes: 48_000_000_000, targetCount: 1, hasTargets: true,
    });
  });

  it('shows the real running backup', async () => {
    const run = { id: 'lauf-1', itemName: 'Dokumente', itemIndex: 1, itemCount: 1, percent: null, waiting: 0 };
    events.emit({ type: 'run', run });
    expect((await real.getOverview(now)).running).toEqual(run);
  });
});
