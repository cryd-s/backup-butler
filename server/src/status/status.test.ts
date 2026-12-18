import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRealOverview } from '../overview/real.ts';
import { RunEvents } from '../runs/events.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { type Item, ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { createStatus } from './status.ts';
import { keyOf } from './view.ts';

// Local time through the local constructor: the same moment of the day in every zone.
const NOW = new Date(2026, 11, 14, 12, 0);
const iso = (days: number): string => new Date(2026, 11, 14 - days, 3, 0).toISOString();

let dir: string;
let db: DatabaseSync;
let shares: string;
let items: ItemStore;
let targets: TargetStore;
let pairs: PairStore;

const deps = () => ({
  items, areas: new LegacyAreaStore(db), targets, pairs, settings: new SettingsStore(db), events: new RunEvents(), sharesRoot: shares,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-status-'));
  db = openDatabase(path.join(dir, 'config'));
  shares = path.join(dir, 'mnt', 'user');
  fs.mkdirSync(shares, { recursive: true });
  items = new ItemStore(db);
  targets = new TargetStore(db);
  pairs = new PairStore(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function target(name: string): Target {
  return targets.add({ name, kind: 'local', location: path.join(dir, 'mnt', 'disk1', name), repoId: name.padEnd(64, '0') });
}

function folder(name: string, ...ticked: Target[]): Item {
  const ref = path.join(shares, name);
  fs.mkdirSync(ref, { recursive: true });
  const item = items.addFolder(ref, [], []);
  items.update(item.id, { targetIds: ticked.map((t) => t.id) });
  return items.get(item.id)!;
}

function stored(item: Item, at: Target, time: string, lastResult: 'ok' | 'error' = 'ok'): void {
  items.setSourceState(item.id, { lastSizeBytes: 100 });
  pairs.ensure(item.id, at.id);
  pairs.update(item.id, at.id, { lastResult: 'ok', lastSuccessAt: time, lastDurationSeconds: 1, lastSnapshotId: 'abc', firstComplete: true });
  if (lastResult === 'error') pairs.update(item.id, at.id, { lastResult });
}

describe('the state of the server', () => {
  it('get(now) and getOverview(now).status say the same', async () => {
    const disk = target('Platte');
    const other = target('Zweite');
    const docs = folder('Dokumente', disk, other);
    stored(docs, disk, iso(1), 'error');
    stored(docs, other, iso(1));
    const photos = folder('Fotos', disk);
    stored(photos, disk, iso(3));
    // Daily at 03:00: a success three days ago is overdue, the one of the night before is not.
    targets.setSchedule(disk.id, { kind: 'daily', time: '03:00' }, null);
    targets.setSchedule(other.id, { kind: 'daily', time: '03:00' }, null);
    folder('Musik');
    items.update(folder('Alt', disk).id, { enabled: false });

    const overview = createRealOverview(deps());
    const said = await overview.status.get(NOW);
    const shown = (await overview.getOverview(NOW)).status;
    expect({ health: shown.health, reasons: shown.reasons, pending: shown.pending, idleNote: shown.idleNote }).toEqual(said);
    expect(said.health).toBe('error');
    expect(said.reasons.map((r) => r.code)).toEqual(['failed', 'overdue', 'no_target']);
    // A source of its own over the same stores says the same.
    expect(await createStatus(deps()).get(NOW)).toEqual(said);
  });

  it('get(now) and getOverview(now).status say the same before anything was stored', async () => {
    folder('Dokumente');
    const overview = createRealOverview(deps());
    const said = await overview.status.get(NOW);
    const shown = (await overview.getOverview(NOW)).status;
    expect(said).toEqual({ health: 'idle', reasons: [{ code: 'setup_no_target', level: 'note', notify: false, areas: ['folders'], key: 'setup_no_target|-|-|-' }], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: 'setup' });
    expect({ health: shown.health, reasons: shown.reasons, pending: shown.pending, idleNote: shown.idleNote }).toEqual(said);
  });

  it('keys carry the ids of item and target', async () => {
    const disk = target('Platte');
    const docs = folder('Dokumente', disk);
    stored(docs, disk, iso(1), 'error');
    const music = folder('Musik');
    items.setSourceState(music.id, { lastSizeBytes: 100 });
    const { reasons } = await createStatus(deps()).get(NOW);
    expect(reasons.map((r) => r.key)).toEqual([
      keyOf('failed', { itemId: docs.id, targetId: disk.id }),
      keyOf('no_target', { itemId: music.id }),
    ]);
    expect(reasons[0]!.key).toBe(`failed|${docs.id}|${disk.id}|-`);
    // The names stand beside the key, never in it.
    expect(reasons[0]).toMatchObject({ item: 'Dokumente', target: 'Platte' });
    for (const { key } of reasons) expect(key).not.toMatch(/Dokumente|Musik|Platte/);
  });
});
