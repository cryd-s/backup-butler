import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Health, LiveRun, RunResult, Schedule } from '../api-types.ts';
import { fileCall, hangingFileCalls } from '../fs/bounded.ts';
import * as dirents from '../fs/dirents.ts';
import { SKIP_MARKER, writeSkipMarker } from '../fs/paths.ts';
import { DockerCatalog } from '../docker/catalog.ts';
import { FakeDocker } from '../docker/fake.ts';
import { COPY_SIZE_WAIT_MS, DOCKER_LIMITS, HANGING_FILE_CALLS_MAX, VM_LIMITS } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import { DEFAULT_SCHEDULE_SETTING, defaultSchedule, effectiveSchedule } from '../schedule/target-schedule.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ContainerStore } from '../store/containers.ts';
import { type Item, ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { ProtectedDayStore } from '../store/protected-days.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { VmCatalog } from '../vm/catalog.ts';
import { FakeVm, type FakeVmInit } from '../vm/fake.ts';
import { lastDays } from './days.ts';
import type { OverviewProvider } from './provider.ts';
import { createRealOverview } from './real.ts';

const now = new Date('2026-12-01T12:00:00Z');

let dir: string;
let db: DatabaseSync;
let shares: string;
let items: ItemStore;
let areas: LegacyAreaStore;
let targets: TargetStore;
let pairs: PairStore;
let settings: SettingsStore;
let events: RunEvents;
let overview: OverviewProvider;

// Etappe 9: with the rows of target_kinds, as main.ts gives them; without a row every kind follows its target, so every
// test that sets none reads the overview as before.
const deps = () => ({ items, areas, targets, pairs, settings, events, sharesRoot: shares, targetKinds: new TargetKindStore(db) });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-overview-'));
  db = openDatabase(path.join(dir, 'config'));
  shares = path.join(dir, 'mnt', 'user');
  fs.mkdirSync(shares, { recursive: true });
  items = new ItemStore(db);
  areas = new LegacyAreaStore(db);
  targets = new TargetStore(db);
  pairs = new PairStore(db);
  settings = new SettingsStore(db);
  events = new RunEvents();
  overview = createRealOverview(deps());
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A folder below the shares with the given subfolders, added as an entry that ticks no target. */
function folder(name: string, subfolders: string[] = [], excluded: string[] = []): Item {
  const ref = path.join(shares, name);
  fs.mkdirSync(ref, { recursive: true });
  for (const sub of subfolders) fs.mkdirSync(path.join(ref, sub));
  return items.addFolder(ref, excluded, []);
}

/** A target in the database only. */
function target(name: string, kind: 'local' | 'storagebox' = 'local'): Target {
  const repoId = name.padEnd(64, '0');
  if (kind === 'storagebox') {
    return targets.add({
      name, kind, repoId, uploadLimitMbit: 20,
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'key' },
    });
  }
  return targets.add({ name, kind, location: path.join(dir, 'mnt', 'disk1', name), repoId });
}

/** The folder ticks the targets (and nothing else). */
function tick(item: Item, ...ticked: Target[]): void {
  items.update(item.id, { targetIds: ticked.map((t) => t.id) });
}

/** A folder that ticks one target. */
function ticking(name: string, at: Target, subfolders: string[] = []): Item {
  const item = folder(name, subfolders);
  tick(item, at);
  return item;
}

/** One finished backup of the folder into the target, and the folder's size. */
function backedUp(item: Item, at: Target, time: string, sizeBytes: number, result: 'ok' | 'warning' = 'ok'): void {
  items.setSourceState(item.id, { lastSizeBytes: sizeBytes });
  pairs.ensure(item.id, at.id);
  pairs.update(item.id, at.id, {
    lastResult: result, lastSuccessAt: time, lastDurationSeconds: 42, lastSnapshotId: 'abc', firstComplete: true,
  });
}

/** The last attempt failed. */
function failed(item: Item, at: Target): void {
  pairs.ensure(item.id, at.id);
  pairs.update(item.id, at.id, { lastResult: 'error' });
}

const read = () => overview.getOverview(now);
const folderItems = async () => (await read()).areas[0]!.items;
const states = async (item: Item) => (await folderItems()).find((i) => i.id === item.id)!.pairs.map((p) => [p.targetName, p.state]);

describe('the real overview', () => {
  it('shows the own numbers of a folder, and a damaged overall schedule as manual', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    items.update(docs.id, { retention: { daily: 3, weekly: 2, monthly: 1 } });
    folder('Fotos');
    let o = await overview.getOverview(now);
    // The numbers are the targets' and the folders' own.
    expect(o.areas[0]!.items.map((i) => i.retention)).toEqual([{ daily: 3, weekly: 2, monthly: 1 }, null]);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    o = await overview.getOverview(now);
    expect(o.areas[0]!.targets[0]).toMatchObject({ schedule: { kind: 'daily', time: '03:00' }, own: false });
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '99:99' }));
    const damaged = await overview.getOverview(now);
    expect(damaged.areas[0]!.targets[0]).toMatchObject({ schedule: null, nextDueAt: null });
    expect(damaged.status.nextBackupAt).toBeNull();
  });

  it('is idle and empty without entries', async () => {
    const none = { targets: [], sameTargets: true, defaultTargetIds: [] };
    expect(await read()).toEqual({
      status: {
        health: 'idle', lastBackupAt: null, nextBackupAt: null, nextBackupTarget: null, nextBackupAreas: null, protectedBytes: 0, targetCount: 0,
        hasTargets: false, reasons: [], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: 'nothing_on', firstUpload: null, yieldNote: null,
      },
      areas: [
        { kind: 'folders', items: [], ...none },
        { kind: 'docker', items: [], ...none },
        { kind: 'vms', items: [], ...none },
      ],
      running: null,
      targets: [],
      // Without the run results (P13): 28 days of null, the last one today.
      days: lastDays(now, 28).map((day) => ({ day, result: null })),
      history: [],
    });
  });

  it('shows the deeper folders a folder leaves out, sorted, and counts only the first level (Etappe 16)', async () => {
    const docs = folder('medien', ['Filme', 'Musik', 'Cache'], ['Cache', 'Musik/alt/b', 'Filme/Metadata']);
    const [item] = (await overview.getOverview(now)).areas[0]!.items;
    expect(item).toMatchObject({ id: docs.id, excludedPaths: ['Filme/Metadata', 'Musik/alt/b'], subfolders: { selected: 2, total: 3 } });
  });

  it('names the share of a folder inside one, with the path below it; a share itself and a folder outside get none', async () => {
    const share = folder('Medien');
    const deep = folder(path.join('Medien', 'Fotos', '2023'));
    const direct = folder(path.join('Dokumente', 'Steuer'));
    const outside = path.join(dir, 'mnt', 'disk1', 'Fremd');
    fs.mkdirSync(path.join(outside, 'innen'), { recursive: true });
    const away = items.addFolder(path.join(outside, 'innen'), [], []);
    const shown = await folderItems();
    const of = (item: Item) => shown.find((candidate) => candidate.id === item.id)!;
    expect(of(deep).parent).toEqual({ name: 'Medien', path: path.join(shares, 'Medien'), rest: 'Fotos/2023' });
    expect(of(direct).parent).toEqual({ name: 'Dokumente', path: path.join(shares, 'Dokumente'), rest: 'Steuer' });
    expect(of(share)).not.toHaveProperty('parent');
    expect(of(away)).not.toHaveProperty('parent');
  });

  it('is idle before the first backup', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk, ['Steuer']);
    areas.setDefaultTargets('folders', [disk.id]);
    const o = await read();
    // Nothing is in the target yet: it holds none of the bytes. Set up and waiting for the first backup (Design 2.3).
    expect(o.status).toEqual({
      health: 'idle', lastBackupAt: null, nextBackupAt: null, nextBackupTarget: null, nextBackupAreas: null, protectedBytes: 0, targetCount: 0,
      hasTargets: true, reasons: [], pending: { folders: 1, containers: 0, vms: 0 }, idleNote: 'ready', firstUpload: null, yieldNote: null,
    });
    expect(o.areas[0]).toMatchObject({ defaultTargetIds: [disk.id], sameTargets: true });
    expect(o.areas[0]!.items).toEqual([{
      id: docs.id, name: 'Dokumente', enabled: true, subfolders: { selected: 1, total: 1 }, sizeBytes: null,
      lastBackupAt: null, lastDurationSeconds: null, path: docs.ref, excludedPaths: [], sourceMissing: false,
      lastWarning: null, targetIds: [disk.id], formerTargets: [], retention: null,
      pairs: [{
        targetId: disk.id, targetName: 'Lokale Platte', kind: 'local', state: 'waiting', lastSuccessAt: null, nextDueAt: null,
        overdueDays: null, upload: null, copiedFrom: null,
      }],
    }]);
  });

  it('is ok after a backup and adds up sizes', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    const c = ticking('Medien', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(b, disk, '2026-12-01T04:30:00.000Z', 2500);
    backedUp(c, disk, '2026-12-01T04:00:00.000Z', 500);
    const o = await read();
    expect(o.status).toMatchObject({ health: 'ok', lastBackupAt: '2026-12-01T04:30:00.000Z', nextBackupAt: null, protectedBytes: 4000, targetCount: 1 });
    expect(o.areas[0]!.targets.map((t) => t.id)).toEqual([disk.id]);
    expect(o.areas[0]!.items[1]).toMatchObject({
      name: 'Fotos', sizeBytes: 2500, lastBackupAt: '2026-12-01T04:30:00.000Z', lastDurationSeconds: 42,
    });
  });

  it('counts only the targets that hold every counted folder (\u201eGesichert … auf N Zielen\u201c)', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    const docs = ticking('Paperless', disk);
    const photos = folder('Fotos');
    tick(photos, disk, box);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 5000);
    backedUp(photos, disk, '2026-12-01T03:10:00.000Z', 300_000);
    // Fotos' first upload to the box is at 10 %; Paperless does not tick the box.
    pairs.ensure(photos.id, box.id);
    pairs.setUpload(photos.id, box.id, { doneBytes: 30_000, totalBytes: 300_000, progressAt: now.toISOString() });
    expect((await read()).status).toMatchObject({ protectedBytes: 305_000, targetCount: 1 });
    // Fotos complete in the box: Paperless still does not tick it.
    backedUp(photos, box, '2026-12-01T05:00:00.000Z', 300_000);
    expect((await read()).status.targetCount).toBe(1);
    // Paperless ticks the box too and its first upload there is unfinished.
    tick(docs, disk, box);
    pairs.ensure(docs.id, box.id);
    pairs.setUpload(docs.id, box.id, { doneBytes: 100, totalBytes: 5000, progressAt: now.toISOString() });
    expect((await read()).status.targetCount).toBe(1);
    // Both folders complete in both targets.
    backedUp(docs, box, '2026-12-01T06:00:00.000Z', 5000);
    expect((await read()).status).toMatchObject({ protectedBytes: 305_000, targetCount: 2 });
  });

  it('counts no target while no counted folder has a success in a target it ticks', async () => {
    const disk = target('Lokale Platte');
    const usb = target('USB-Platte');
    const docs = ticking('Dokumente', disk);
    const photos = ticking('Fotos', disk);
    backedUp(docs, usb, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(photos, usb, '2026-12-01T03:00:00.000Z', 2000);
    failed(photos, disk);
    expect((await read()).status).toMatchObject({ protectedBytes: 3000, targetCount: 0 });
  });

  it('is a warning when one item had unreadable files, an error when one failed', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(b, disk, '2026-12-01T03:10:00.000Z', 2000, 'warning');
    pairs.update(b.id, disk.id, { lastWarning: 'unreadable' });
    expect((await read()).status).toMatchObject({ health: 'warning', protectedBytes: 3000 });
    // A failure keeps the last success: the size and the time stay.
    failed(a, disk);
    expect((await read()).status).toMatchObject({
      health: 'error', lastBackupAt: '2026-12-01T03:10:00.000Z', nextBackupAt: null, protectedBytes: 3000, targetCount: 1,
      reasons: [{ code: 'failed', item: 'Dokumente', target: 'Lokale Platte', copy: false }, { code: 'unreadable', item: 'Fotos' }],
    });
    expect((await folderItems())[0]).toMatchObject({ sizeBytes: 1000, lastBackupAt: '2026-12-01T03:00:00.000Z' });
    expect((await folderItems())[0]!.pairs.map((p) => p.state)).toEqual(['failed']);
  });

  it('passes on what the last backup warned of', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    const c = ticking('Medien', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 40_000_000, 'warning');
    items.setSourceState(a.id, { holdBytes: 100_000_000 });
    backedUp(b, disk, '2026-12-01T03:00:00.000Z', 1000, 'warning');
    pairs.update(b.id, disk.id, { lastWarning: 'unreadable' });
    backedUp(c, disk, '2026-12-01T03:00:00.000Z', 1000);
    const o = await read();
    expect(o.areas[0]!.items.map((i) => [i.name, i.lastWarning])).toEqual([
      ['Dokumente', 'shrunk'], ['Fotos', 'unreadable'], ['Medien', null],
    ]);
    expect(o.status.health).toBe('warning');
    expect(o.areas[0]!.items[1]!.pairs[0]!.state).toBe('unreadable');
    // The size held is not shown: the overview tells the size of the last backup.
    expect(o.areas[0]!.items[0]).toMatchObject({ sizeBytes: 40_000_000 });
    expect(o.areas[0]!.items[0]).not.toHaveProperty('holdBytes');
  });

  it('shows a folder that shrank and was incomplete like one that only shrank while its hold stands', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 40_000_000, 'warning');
    items.setSourceState(a.id, { holdBytes: 100_000_000 });
    backedUp(b, disk, '2026-12-01T03:00:00.000Z', 40_000_000, 'warning');
    pairs.update(b.id, disk.id, { lastWarning: 'unreadable' });
    items.setSourceState(b.id, { holdBytes: 100_000_000 });
    const [shrunk, incomplete] = (await read()).areas[0]!.items;
    expect(shrunk).toMatchObject({ lastWarning: 'shrunk' });
    expect({
      ...incomplete, id: shrunk!.id, name: shrunk!.name, path: shrunk!.path, pairs: shrunk!.pairs,
    }).toEqual(shrunk);
  });

  it('ignores switched-off items for the state', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(b, disk, '2026-12-01T05:00:00.000Z', 9000);
    failed(b, disk);
    items.update(b.id, { enabled: false });
    const o = await read();
    // The last backup is that of any entry; the size counts the switched-on ones.
    expect(o.status).toMatchObject({ health: 'ok', lastBackupAt: '2026-12-01T05:00:00.000Z', nextBackupAt: null, protectedBytes: 1000, targetCount: 1 });
    // The entry is still shown, as it is.
    expect(o.areas[0]!.items[1]).toMatchObject({ name: 'Fotos', enabled: false, sizeBytes: 9000 });
    // Nothing switched on, but backups were made: not "nothing backed up".
    items.update(a.id, { enabled: false });
    expect((await read()).status).toMatchObject({ health: 'warning', lastBackupAt: '2026-12-01T05:00:00.000Z', protectedBytes: 0, targetCount: 0 });
  });

  it('names the last backup of any entry, switched off included', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(b, disk, '2026-12-01T06:00:00.000Z', 2000);
    // A switched-off entry with a younger backup than the switched-on one.
    items.update(b.id, { enabled: false });
    expect((await read()).status).toMatchObject({ lastBackupAt: '2026-12-01T06:00:00.000Z', protectedBytes: 1000 });
    // Everything switched off after a backup: that backup's time, nothing protected.
    items.update(a.id, { enabled: false });
    expect((await read()).status).toMatchObject({ health: 'warning', lastBackupAt: '2026-12-01T06:00:00.000Z', protectedBytes: 0 });
  });

  it('is idle with nothing switched on only while no entry was ever stored', async () => {
    const disk = target('Lokale Platte');
    const a = ticking('Dokumente', disk);
    const b = ticking('Fotos', disk);
    items.update(a.id, { enabled: false });
    items.update(b.id, { enabled: false });
    expect((await read()).status.health).toBe('idle');
    // A failed first attempt stored nothing.
    failed(b, disk);
    expect((await read()).status.health).toBe('idle');
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 100);
    expect((await read()).status.health).toBe('warning');
  });

  type Result = 'ok' | 'warning' | 'error' | null;
  type Spec = { enabled: boolean; result: Result; succeeded: boolean; gone: boolean };
  const stored = (result: Result) => result === 'ok' || result === 'warning';
  const on = (result: Result, succeeded = stored(result)): Spec => ({ enabled: true, result, succeeded, gone: false });
  const off = (result: Result, succeeded = stored(result)): Spec => ({ enabled: false, result, succeeded, gone: false });
  const vanished = (spec: Spec): Spec => ({ ...spec, gone: true });

  // Checked in this order, over switched-on entries only (Design 2.3): a failed pair is an error; idle when none was ever
  // stored (with none switched on: when no entry at all was ever stored); a warning for a warning, a missing folder, an
  // entry that ticks no target or nothing switched on; waiting for an entry whose pair waits for its first backup; else ok.
  it.each<[Health, string, Spec[], 'target' | 'no target']>([
    ['idle', 'no entry', [], 'target'],
    ['idle', 'no entry and no target', [], 'no target'],
    ['idle', 'one switched-on entry never stored', [on(null)], 'target'],
    ['idle', 'nothing ever stored and no target', [on(null)], 'no target'],
    ['idle', 'one switched-on entry with a result but no time of success', [on('ok', false)], 'target'],
    ['ok', 'one switched-on entry stored', [on('ok')], 'target'],
    ['ok', 'two switched-on entries stored', [on('ok'), on('ok')], 'target'],
    // Stored states, and no target ticked now: not idle, and not fine.
    ['warning', 'entries stored before and the folder now without a target', [on('ok')], 'no target'],
    ['waiting', 'one ok and one switched-on entry never stored', [on('ok'), on(null)], 'target'],
    ['warning', 'one switched-on entry with unreadable files', [on('warning')], 'target'],
    ['warning', 'one ok and one with unreadable files', [on('ok'), on('warning')], 'target'],
    ['warning', 'an ok entry whose folder vanished', [vanished(on('ok'))], 'target'],
    ['warning', 'one ok and one ok whose folder vanished', [on('ok'), vanished(on('ok'))], 'target'],
    ['error', 'one switched-on entry that failed at its first backup', [on('error')], 'target'],
    ['error', 'one switched-on entry that failed after an earlier success', [on('error', true)], 'target'],
    ['error', 'one ok and one failed', [on('ok'), on('error', true)], 'target'],
    ['error', 'one with unreadable files and one failed', [on('warning'), on('error')], 'target'],
    ['error', 'one failed and one never stored', [on(null), on('error')], 'target'],
    // A pair of a target the folder no longer ticks is no pair of the folder: the failure does not count.
    ['warning', 'one failed after an earlier success and no target', [on('error', true)], 'no target'],
    ['warning', 'only a switched-off entry that failed after an earlier success', [off('error', true)], 'target'],
    ['warning', 'only a switched-off entry stored', [off('ok')], 'target'],
    ['idle', 'only a switched-off entry that failed at its first backup', [off('error')], 'target'],
    ['idle', 'only a switched-off entry never stored', [off(null)], 'no target'],
    ['idle', 'one never stored and a switched-off one stored', [on(null), off('ok')], 'target'],
    ['ok', 'one ok and a switched-off one that failed', [on('ok'), off('error')], 'target'],
    ['ok', 'one ok and a switched-off one with unreadable files', [on('ok'), off('warning')], 'target'],
    ['ok', 'one ok and a switched-off one never stored', [on('ok'), off(null)], 'target'],
    ['ok', 'one ok and a switched-off one whose folder vanished', [on('ok'), vanished(off('ok'))], 'target'],
  ])('is %s for %s', async (health, _, specs, targeted) => {
    const disk = target('Lokale Platte');
    for (const [index, spec] of specs.entries()) {
      const item = folder(`Ordner-${index}`);
      if (targeted === 'target') tick(item, disk);
      if (spec.succeeded) backedUp(item, disk, `2026-12-01T0${index}:00:00.000Z`, 100, spec.result === 'warning' ? 'warning' : 'ok');
      if (spec.result === 'warning') pairs.update(item.id, disk.id, { lastWarning: 'unreadable' });
      if (spec.result === 'error') failed(item, disk);
      if (!spec.enabled) items.update(item.id, { enabled: false });
      if (spec.gone) fs.rmSync(item.ref, { recursive: true });
    }
    expect((await read()).status.health).toBe(health);
  });

  it('shows a folder with stored states and no ticked target as that: no pair, the former targets, not idle and not fine', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    const docs = folder('Dokumente');
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    backedUp(docs, box, '2026-11-30T03:00:00.000Z', 100);
    const o = await read();
    expect(o.areas[0]!.items[0]).toMatchObject({
      targetIds: [], pairs: [], lastBackupAt: null,
      formerTargets: [{ targetId: disk.id, name: 'Lokale Platte' }, { targetId: box.id, name: 'Storage Box' }],
    });
    // The stored states count as stored: the status says so and warns of the missing target, with the folder's name.
    expect(o.status).toMatchObject({
      health: 'warning', lastBackupAt: '2026-12-01T03:00:00.000Z', targetCount: 0, reasons: [{ code: 'no_target', item: 'Dokumente' }],
    });
    expect(o.areas[0]!.targets).toEqual([]);
    // A folder that was never stored, without a target, is not stored: idle.
    items.remove(docs.id);
    expect((await read()).status.health).toBe('idle');
  });

  it('names the targets a new folder ticks beforehand in the head while no folder is switched on', async () => {
    const disk = target('Lokale Platte');
    areas.setDefaultTargets('folders', [disk.id, 'entfernt']);
    let o = await read();
    // The head names the target a new folder ticks, before the first folder is added; nothing is due.
    expect(o.areas[0]).toMatchObject({ defaultTargetIds: [disk.id] });
    expect(o.areas[0]!.targets.map((entry) => entry.id)).toEqual([disk.id]);
    // Named in the head, yet it holds nothing: „Gesichert" names no target.
    expect(o.status.targetCount).toBe(0);
    // With a switched-on folder the head names what the folders tick, and nothing else.
    const docs = folder('Dokumente');
    items.update(docs.id, { targetIds: [] });
    o = await read();
    expect(o.areas[0]!.targets).toEqual([]);
    tick(docs, disk);
    expect((await read()).areas[0]!.targets.map((entry) => entry.id)).toEqual([disk.id]);
    const other = target('Zweite Platte');
    tick(docs, other);
    const shown = (await read()).areas[0]!;
    expect(shown.targets.map((entry) => entry.id)).toEqual([other.id]);
    expect(shown.defaultTargetIds).toEqual([disk.id]);
  });

  it('waits for a folder that has nothing in any target it ticks now, whatever it stored before', async () => {
    const disk = target('Lokale Platte');
    const usb = target('USB-Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    expect((await read()).status.health).toBe('ok');
    // Moved to a target it was never backed up to: the pair waits, and so does the head (Design 2.3), until it is overdue.
    tick(docs, usb);
    let o = await read();
    expect(await states(docs)).toEqual([['USB-Platte', 'waiting']]);
    expect(o.areas[0]!.items[0]!.lastBackupAt).toBeNull();
    expect(o.status).toMatchObject({ health: 'waiting', reasons: [], pending: { folders: 1, containers: 0, vms: 0 } });
    // The old target removed, and a Storage Box whose first upload has begun: still nothing in a ticked target.
    const box = target('Storage Box', 'storagebox');
    targets.remove(disk.id);
    tick(docs, box);
    pairs.ensure(docs.id, box.id);
    pairs.setUpload(docs.id, box.id, { doneBytes: 10, totalBytes: 100, progressAt: now.toISOString() });
    o = await read();
    expect(await states(docs)).toEqual([['Storage Box', 'first_upload_paused']]);
    expect(o.areas[0]!.items[0]!.formerTargets).toEqual([]);
    expect(o.status.health).toBe('waiting');
    // Once it holds a state in a ticked target, it is fine again.
    backedUp(docs, box, '2026-12-01T05:00:00.000Z', 100);
    expect((await read()).status.health).toBe('ok');
  });

  it('names a former target only where the folder holds a state', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    const docs = ticking('Dokumente', disk);
    pairs.ensure(docs.id, box.id);
    pairs.update(docs.id, box.id, { lastResult: 'error' });
    expect((await folderItems())[0]!.formerTargets).toEqual([]);
    pairs.update(docs.id, box.id, { lastResult: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', firstComplete: true });
    expect((await folderItems())[0]!.formerTargets).toEqual([{ targetId: box.id, name: 'Storage Box' }]);
  });

  describe('a first upload with nothing stored yet', () => {
    // The table above cannot make a pair with an upload, so its two rows for them are here.
    function firstUpload(progressAt: string): void {
      const box = target('Storage Box', 'storagebox');
      const photos = ticking('Fotos', box);
      pairs.ensure(photos.id, box.id);
      pairs.setUpload(photos.id, box.id, { doneBytes: 10, totalBytes: 100, progressAt });
    }

    it('waits while it is paused and made progress in the last two days: a begun first upload is no longer idle', async () => {
      firstUpload('2026-11-30T12:00:00.000Z');
      const o = await read();
      expect(o.areas[0]!.items[0]!.pairs[0]!.state).toBe('first_upload_paused');
      expect(o.status).toMatchObject({ health: 'waiting', reasons: [], pending: { folders: 1, containers: 0, vms: 0 }, idleNote: null });
    });

    it('is a warning once it made no progress for two days, as its reason says', async () => {
      firstUpload('2026-11-28T11:00:00.000Z');
      const o = await read();
      expect(o.areas[0]!.items[0]!.pairs[0]!.state).toBe('first_upload_stalled');
      expect(o.status).toMatchObject({ health: 'warning', reasons: [{ code: 'upload_stalled', days: 3 }] });
    });
  });

  it('tells whether a target is set up, also while no folder ticks one', async () => {
    expect((await read()).status.hasTargets).toBe(false);
    const docs = folder('Dokumente');
    items.update(docs.id, { targetIds: [] });
    expect((await read()).status).toMatchObject({ hasTargets: false, targetCount: 0 });
    // A target that no folder ticks: the head names none, yet one is set up.
    const disk = target('Lokale Platte');
    expect((await read()).status).toMatchObject({ hasTargets: true, targetCount: 0 });
    targets.remove(disk.id);
    expect((await read()).status.hasTargets).toBe(false);
  });

  it('counts a removed target as no target', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    expect((await read()).status.health).toBe('ok');
    targets.remove(disk.id);
    // Its pairs go with it; what the folder was is not forgotten (its size is known): the folder is no longer backed up.
    const o = await read();
    expect(o.status).toMatchObject({ health: 'warning', targetCount: 0 });
    expect(o.areas[0]!.items[0]).toMatchObject({ pairs: [], formerTargets: [], targetIds: [] });
  });

  it('counts a folder as backed up only without failed or overdue pairs', async () => {
    // Weekly box: 6 days old is fine, 8 days is overdue. The count of the head is the UI's: at least one success in an
    // effective target and no effective pair failed or overdue; a running first upload counts for nothing against it.
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    targets.setSchedule(box.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, null);
    const fine = folder('Fein');
    const late = folder('Spaet');
    const broken = folder('Kaputt');
    const growing = folder('Waechst');
    for (const item of [fine, late, broken, growing]) tick(item, disk, box);
    backedUp(fine, disk, '2026-12-01T03:00:00.000Z', 1);
    backedUp(fine, box, '2026-11-25T04:00:00.000Z', 1);
    backedUp(late, disk, '2026-12-01T03:00:00.000Z', 1);
    backedUp(late, box, '2026-11-23T04:00:00.000Z', 1);
    backedUp(broken, disk, '2026-12-01T03:00:00.000Z', 1);
    backedUp(broken, box, '2026-11-30T04:00:00.000Z', 1);
    failed(broken, box);
    backedUp(growing, disk, '2026-12-01T03:00:00.000Z', 1);
    pairs.ensure(growing.id, box.id);
    pairs.setUpload(growing.id, box.id, { doneBytes: 100, totalBytes: 1000, progressAt: now.toISOString() });
    const shown = await folderItems();
    const stateOf = (item: Item) => shown.find((i) => i.id === item.id)!.pairs.map((p) => p.state);
    expect(stateOf(fine)).toEqual(['ok', 'ok']);
    expect(stateOf(late)).toEqual(['ok', 'overdue']);
    expect(shown.find((i) => i.id === late.id)!.pairs[1]).toMatchObject({ overdueDays: 8 });
    expect(stateOf(broken)).toEqual(['ok', 'failed']);
    expect(stateOf(growing)).toEqual(['ok', 'first_upload_paused']);
    const counted = shown.filter(
      (i) => i.pairs.some((p) => p.lastSuccessAt !== null) && !i.pairs.some((p) => p.state === 'failed' || p.state === 'overdue'),
    );
    expect(counted.map((i) => i.name)).toEqual(['Fein', 'Waechst']);
    // The most important reason: a failed pair before an overdue one.
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'failed', item: 'Kaputt', target: 'Storage Box', copy: false });
    pairs.update(broken.id, box.id, { lastResult: 'ok' });
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'overdue', item: 'Spaet', target: 'Storage Box', days: 8 });
  });

  /** A target of OneDrive in the database only, with the sign-in as the last check left it. */
  function drive(name: string, signin: 'ok' | 'expired', id?: string): Target {
    const added = targets.add({
      ...(id === undefined ? {} : { id }), name, kind: 'onedrive', repoId: name.padEnd(64, '0'), signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    if (signin === 'expired') targets.setSignin(added.id, 'expired');
    return targets.get(added.id)!;
  }

  it('names an expired sign-in first, as an error', async () => {
    const disk = target('Lokale Platte');
    const od = drive('OneDrive', 'expired');
    // A pair overdue and one failed: the expired sign-in still comes before both.
    const late = ticking('Spaet', disk);
    backedUp(late, disk, '2026-11-01T00:00:00Z', 10);
    const broken = folder('Kaputt');
    tick(broken, disk, od);
    failed(broken, disk);
    const o = await read();
    expect(o.status.health).toBe('error');
    expect(o.status.reasons[0]).toMatchObject({ code: 'signin_expired', target: 'OneDrive', targetKind: 'onedrive' });
    // A sign-in that is fine says nothing.
    targets.setSignin(od.id, 'ok');
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'failed', item: 'Kaputt', target: 'Lokale Platte', copy: false });
  });

  it('names an expired sign-in at Google with its kind', async () => {
    const gd = targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: 'g'.repeat(64), signin: 'ok', settings: { path: 'Unraid-Backup' } });
    targets.setSignin(gd.id, 'expired');
    tick(folder('Dokumente'), gd);
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'signin_expired', target: 'Google Drive', targetKind: 'gdrive' });
  });

  it('names every expired sign-in, each once, by name in German order, whatever order the folders tick them in', async () => {
    // Two expired, the older one has the later name: all are named now (Design 3.2), equal codes by name.
    const older = drive('Zebra', 'expired');
    const newer = drive('Alpha', 'expired');
    const item = folder('Dokumente');
    tick(item, newer, older);
    const named = async () => (await read()).status.reasons.map((r) => (r.code === 'signin_expired' ? r.target : r.code));
    expect(await named()).toEqual(['Alpha', 'Zebra']);
    const other = folder('Fotos');
    tick(other, older, newer);
    expect(await named()).toEqual(['Alpha', 'Zebra']);
  });

  it('names two expired sign-ins made at the same time by name, not by id', async () => {
    // The id order goes against the name order; made first and ticked first, so that neither favours the name.
    const byName = drive('Alpha', 'expired', 'z-last');
    const byId = drive('Zebra', 'expired', 'a-first');
    db.prepare('update targets set created_at = ?').run('2026-01-01T00:00:00.000Z');
    const item = folder('Dokumente');
    tick(item, byName, byId);
    expect((await read()).status.reasons).toMatchObject([
      { code: 'signin_expired', target: 'Alpha', targetKind: 'onedrive', key: 'signin_expired|-|z-last|-' },
      { code: 'signin_expired', target: 'Zebra', targetKind: 'onedrive', key: 'signin_expired|-|a-first|-' },
    ]);
  });

  it('is an error with an expired sign-in although every backup succeeded and none is overdue', async () => {
    const od = drive('OneDrive', 'ok');
    const item = ticking('Dokumente', od);
    backedUp(item, od, '2026-12-01T10:00:00Z', 10);
    expect(await read()).toMatchObject({ status: { health: 'ok', reasons: [] } });
    targets.setSignin(od.id, 'expired');
    expect((await read()).status).toMatchObject({ health: 'error', reasons: [{ code: 'signin_expired', target: 'OneDrive', targetKind: 'onedrive' }] });
    targets.setSignin(od.id, 'ok');
    expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
  });

  it('ignores an expired sign-in of a target no switched-on folder ticks', async () => {
    const od = drive('OneDrive', 'expired');
    const off = folder('Aus');
    tick(off, od);
    items.update(off.id, { enabled: false });
    const disk = target('Lokale Platte');
    const on = ticking('An', disk);
    backedUp(on, disk, '2026-12-01T10:00:00Z', 10);
    const o = await read();
    expect(o.status.reasons).toEqual([]);
    expect(o.status.health).toBe('ok');
    // With no folder switched on at all there is nothing to name either, though a new folder would tick it: only that
    // nothing is switched on.
    areas.setDefaultTargets('folders', [od.id]);
    items.update(on.id, { enabled: false });
    expect((await read()).status.reasons.map((r) => r.code)).toEqual(['nothing_on']);
  });

  it('orders the targets of the head in the house first', async () => {
    const box = target('Storage Box', 'storagebox');
    const disk = target('Lokale Platte');
    const a = folder('Dokumente');
    tick(a, box, disk);
    const o = await read();
    expect(o.areas[0]!.targets.map((t) => [t.name, t.kind, t.own])).toEqual([['Lokale Platte', 'local', false], ['Storage Box', 'storagebox', false]]);
    expect(o.areas[0]!.items[0]!.pairs.map((p) => p.targetName)).toEqual(['Lokale Platte', 'Storage Box']);
    // A target that no switched-on folder ticks is not in the head.
    items.update(a.id, { enabled: false });
    expect((await read()).areas[0]!.targets).toEqual([]);
  });

  it('shows the own rhythm of a target, and the effective one of the others', async () => {
    const box = target('Storage Box', 'storagebox');
    const disk = target('Lokale Platte');
    tick(folder('Dokumente'), disk, box);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    targets.setSchedule(box.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, '2026-12-06T03:00:00.000Z');
    const [first, second] = (await read()).areas[0]!.targets;
    expect(first).toMatchObject({ name: 'Lokale Platte', own: false, schedule: { kind: 'daily', time: '03:00' } });
    expect(second).toMatchObject({ name: 'Storage Box', own: true, schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' }, nextDueAt: '2026-12-06T03:00:00.000Z' });
  });

  it('sameTargets when every switched-on folder ticks the same', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    const a = folder('Dokumente');
    const b = folder('Fotos');
    const c = folder('Medien');
    tick(a, disk, box);
    tick(b, box, disk);
    tick(c, disk);
    expect((await read()).areas[0]!.sameTargets).toBe(false);
    // A switched-off folder does not count.
    items.update(c.id, { enabled: false });
    expect((await read()).areas[0]!.sameTargets).toBe(true);
    tick(b, disk);
    expect((await read()).areas[0]!.sameTargets).toBe(false);
    items.update(b.id, { enabled: false });
    expect((await read()).areas[0]!.sameTargets).toBe(true);
  });

  it('names the next backup with its target', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    tick(folder('Dokumente'), disk, box);
    targets.setSchedule(disk.id, { kind: 'daily', time: '03:00' }, '2026-12-02T02:00:00.000Z');
    targets.setSchedule(box.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, '2026-12-01T15:00:00.000Z');
    let o = await read();
    expect(o.status).toMatchObject({ nextBackupAt: '2026-12-01T15:00:00.000Z', nextBackupTarget: 'Storage Box' });
    expect(o.areas[0]!.items[0]!.pairs.map((p) => [p.targetName, p.nextDueAt])).toEqual([
      ['Lokale Platte', '2026-12-02T02:00:00.000Z'], ['Storage Box', '2026-12-01T15:00:00.000Z'],
    ]);
    // A target that only follows a manual overall schedule has no due time; the others still have.
    targets.setSchedule(box.id, { kind: 'manual' }, null);
    o = await read();
    expect(o.status).toMatchObject({ nextBackupAt: '2026-12-02T02:00:00.000Z', nextBackupTarget: 'Lokale Platte' });
    targets.setSchedule(disk.id, { kind: 'manual' }, null);
    expect((await read()).status).toMatchObject({ nextBackupAt: null, nextBackupTarget: null });
  });

  it('tells the first upload and where it will make room', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    const photos = folder('Fotos');
    tick(photos, disk, box);
    targets.setSchedule(disk.id, { kind: 'daily', time: '03:00' }, '2026-12-02T02:00:00.000Z');
    targets.setSchedule(box.id, { kind: 'manual' }, null);
    backedUp(photos, disk, '2026-12-01T03:00:00.000Z', 312);
    pairs.ensure(photos.id, box.id);
    pairs.setUpload(photos.id, box.id, {
      doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, rateBytesPerSecond: null, progressAt: '2026-12-01T11:00:00.000Z',
    });
    // Begun, and no run works on it: paused; the hint of the status box tells it, without a duration for the run.
    let o = await read();
    const pair = o.areas[0]!.items[0]!.pairs[1]!;
    expect(pair).toMatchObject({
      state: 'first_upload_paused', lastSuccessAt: null,
      upload: { doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 76_800, uploadLimitMbit: 20 },
    });
    expect(o.status.firstUpload).toEqual({
      itemName: 'Fotos', targetName: 'Storage Box', doneBytes: 120_000_000_000, totalBytes: 312_000_000_000,
      remainingSeconds: 76_800, uploadLimitMbit: 20,
    });
    expect(o.status.yieldNote).toBeNull();
    // A run works on it: the pair is under way, and the status says where it makes room.
    events.emit({
      type: 'run',
      run: { id: 'r', itemName: 'Fotos', itemIndex: 1, itemCount: 1, percent: 0.4, waiting: 0, targetName: 'Storage Box', firstUpload: true },
    });
    o = await read();
    expect(o.areas[0]!.items[0]!.pairs[1]!.state).toBe('first_upload');
    expect(o.status.firstUpload).toMatchObject({ itemName: 'Fotos', targetName: 'Storage Box' });
    expect(o.status.yieldNote).toEqual({ at: '2026-12-02T02:00:00.000Z', targetName: 'Lokale Platte' });
    // Two days without progress: a warning, with the reason in words of the status box.
    pairs.setUpload(photos.id, box.id, { progressAt: '2026-11-28T11:00:00.000Z' });
    events.emit({ type: 'run', run: null });
    o = await read();
    expect(o.areas[0]!.items[0]!.pairs[1]!.state).toBe('first_upload_stalled');
    expect(o.status).toMatchObject({ health: 'warning', firstUpload: null, reasons: [{ code: 'upload_stalled', item: 'Fotos', target: 'Storage Box', days: 3 }] });
    // A failed attempt of the first upload is a failure like any other.
    pairs.update(photos.id, box.id, { lastResult: 'error' });
    expect(await states(photos)).toEqual([['Lokale Platte', 'ok'], ['Storage Box', 'failed']]);
  });

  it('counts the present subfolders and those not deselected', async () => {
    // "Weg" was deselected once and is gone; a file and a link are no subfolders.
    const docs = folder('Dokumente', ['Verträge', 'Steuer', 'Scans', 'Downloads'], ['Downloads', 'Weg']);
    fs.writeFileSync(path.join(docs.ref, 'liesmich.txt'), 'x');
    fs.mkdirSync(path.join(shares, 'Anderswo'));
    fs.symlinkSync(path.join(shares, 'Anderswo'), path.join(docs.ref, 'Verweis'), 'junction');
    expect((await folderItems())[0]!.subfolders).toEqual({ selected: 3, total: 4 });
    // Read afresh: one gone, one new (its own subfolder does not count), and the deselected one back.
    fs.rmSync(path.join(docs.ref, 'Steuer'), { recursive: true });
    fs.mkdirSync(path.join(docs.ref, 'Neu', 'tiefer'), { recursive: true });
    fs.mkdirSync(path.join(docs.ref, 'Weg'));
    expect((await folderItems())[0]!.subfolders).toEqual({ selected: 3, total: 5 });
    const empty = folder('Medien');
    expect((await folderItems()).find((i) => i.id === empty.id)!.subfolders).toEqual({ selected: 0, total: 0 });
  });

  it('marks a vanished folder', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk, ['Steuer']);
    const fotos = ticking('Fotos', disk, ['2026']);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 1000);
    fs.rmSync(docs.ref, { recursive: true });
    const o = await read();
    expect(o.areas[0]!.items).toMatchObject([
      { id: docs.id, subfolders: null, sourceMissing: true, sizeBytes: 1000, lastBackupAt: '2026-12-01T03:00:00.000Z', path: docs.ref },
      { id: fotos.id, subfolders: { selected: 1, total: 1 }, sourceMissing: false },
    ]);
  });

  it('marks a folder that is no longer a folder or may no longer be backed up', async () => {
    const file = folder('Datei');
    fs.rmSync(file.ref, { recursive: true });
    fs.writeFileSync(file.ref, 'kein Ordner');
    const linked = folder('Verweis');
    fs.rmSync(linked.ref, { recursive: true });
    fs.mkdirSync(path.join(shares, 'Echt'));
    fs.symlinkSync(path.join(shares, 'Echt'), linked.ref, 'junction');
    const marked = folder('Ziel');
    writeSkipMarker(marked.ref);
    // Its parent became a link (to a folder inside the shares that holds the same name).
    const throughLink = folder(path.join('Ebene', 'innen'));
    fs.mkdirSync(path.join(shares, 'Anders', 'innen'), { recursive: true });
    fs.rmSync(path.join(shares, 'Ebene'), { recursive: true });
    fs.symlinkSync(path.join(shares, 'Anders'), path.join(shares, 'Ebene'), 'junction');
    const below = folder(path.join('Backups', 'innen'));
    writeSkipMarker(path.join(shares, 'Backups'));
    // Stored while the shares lay elsewhere.
    const outsideDir = path.join(dir, 'mnt', 'disk1', 'Alt');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outside = items.addFolder(outsideDir, []);
    const fine = folder('Dokumente', ['Steuer']);
    const shown = await folderItems();
    expect(shown.map((i) => [i.id, i.subfolders, i.sourceMissing])).toEqual([
      [file.id, null, true],
      [linked.id, null, true],
      [marked.id, null, true],
      [throughLink.id, null, true],
      [below.id, null, true],
      [outside.id, null, true],
      [fine.id, { selected: 1, total: 1 }, false],
    ]);
  });

  it('does not call a folder missing that it cannot read, and still shows the others', async () => {
    const docs = folder('Dokumente', ['Steuer']);
    const fotos = folder('Fotos', ['2026']);
    const readDirents = dirents.readDirents;
    vi.spyOn(dirents, 'readDirents').mockImplementation((dirPath) => {
      if (dirPath === docs.ref) {
        return Promise.reject(Object.assign(new Error(`EACCES: permission denied, scandir '${dirPath}'`), { code: 'EACCES', syscall: 'scandir' }));
      }
      return readDirents(dirPath);
    });
    expect((await folderItems()).map((i) => [i.id, i.subfolders, i.sourceMissing])).toEqual([
      [docs.id, null, false],
      [fotos.id, { selected: 1, total: 1 }, false],
    ]);
  });

  it('names only the targets that still exist', async () => {
    const a = target('A');
    const docs = folder('Dokumente');
    backedUp(docs, a, '2026-12-01T03:00:00.000Z', 100);
    items.update(docs.id, { targetIds: [a.id, 'entfernt'] });
    expect((await read()).areas[0]!.targets.map((entry) => entry.name)).toEqual(['A']);
    expect((await read()).areas[0]!.items[0]).toMatchObject({ targetIds: [a.id] });
    expect((await read()).status.targetCount).toBe(1);
    targets.remove(a.id);
    expect((await read()).areas[0]!.targets).toEqual([]);
    expect((await read()).status.targetCount).toBe(0);
  });

  describe('a USB-Platte that is missing', () => {
    // The days are counted in the server's zone: the same zone everywhere the tests run.
    let savedZone: string | undefined;
    beforeEach(() => {
      savedZone = process.env.TZ;
      process.env.TZ = 'Europe/Berlin';
    });
    afterEach(() => {
      if (savedZone === undefined) delete process.env.TZ;
      else process.env.TZ = savedZone;
    });

    /** A USB-Platte in the database only, missed since `missedAt`. */
    function usbDisk(missedAt: string | null): Target {
      const disk = targets.add({ name: 'USB-Platte', kind: 'usb', location: path.join(dir, 'mnt', 'disks', 'usb'), repoId: 'u'.repeat(64) });
      if (missedAt !== null) targets.setMissedAt(disk.id, missedAt);
      return disk;
    }

    it('makes its pairs usb_missing, the state a warning, and says since when, in whole days', async () => {
      const disk = usbDisk('2026-11-27T02:00:00.000Z');
      const docs = ticking('Dokumente', disk);
      backedUp(docs, disk, '2026-11-26T02:00:00.000Z', 1);
      expect(await states(docs)).toEqual([['USB-Platte', 'usb_missing']]);
      expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'usb_missing', target: 'USB-Platte', days: 4 }] });
    });

    it.each([
      ['2026-12-01T02:00:00.000Z', 0],
      ['2026-11-30T11:00:00.000Z', 1],
    ])('counts the days since %s as %i', async (missedAt, days) => {
      const disk = usbDisk(missedAt);
      backedUp(ticking('Dokumente', disk), disk, '2026-11-26T02:00:00.000Z', 1);
      expect((await read()).status.reasons[0]).toMatchObject({ code: 'usb_missing', target: 'USB-Platte', days });
    });

    describe('in days of the calendar of the server, not in periods of 24 hours', () => {
      it.each([
        ['missed by the run at 22:00, looked at 07:00 the next morning: since yesterday', '2026-11-30T21:00:00.000Z', '2026-12-01T06:00:00.000Z', 1],
        ['missed at 03:00, looked at 23:59 the same day: since today', '2026-12-01T02:00:00.000Z', '2026-12-01T22:59:00.000Z', 0],
        ['missed at 00:30 before the clocks go back, looked at 23:59 that day, 24.5 hours later: since today', '2026-10-24T22:30:00.000Z', '2026-10-25T22:59:00.000Z', 0],
        ['missed at 23:30 before the clocks go forward, looked at 23:00 the next day, 22.5 hours later: since yesterday', '2026-03-28T22:30:00.000Z', '2026-03-29T21:00:00.000Z', 1],
      ])('%s', async (_what, missedAt, lookedAt, days) => {
        const disk = usbDisk(missedAt);
        ticking('Dokumente', disk);
        expect((await overview.getOverview(new Date(lookedAt))).status.reasons[0]).toMatchObject({ code: 'usb_missing', target: 'USB-Platte', days });
      });
    });

    it('comes after a failed pair and before an overdue one', async () => {
      const disk = usbDisk('2026-11-30T02:00:00.000Z');
      const local = target('Lokale Platte');
      settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
      const docs = ticking('Dokumente', disk);
      backedUp(docs, disk, '2026-11-29T02:00:00.000Z', 1);
      const late = ticking('Spaet', local);
      backedUp(late, local, '2026-11-20T03:00:00.000Z', 1);
      expect((await read()).status.reasons[0]).toMatchObject({ code: 'usb_missing', target: 'USB-Platte', days: 1 });
      const broken = ticking('Kaputt', local);
      backedUp(broken, local, '2026-12-01T03:00:00.000Z', 1);
      failed(broken, local);
      expect((await read()).status).toMatchObject({
        health: 'error',
        reasons: [
          { code: 'failed', item: 'Kaputt', target: 'Lokale Platte', copy: false },
          { code: 'usb_missing', target: 'USB-Platte', days: 1 },
          { code: 'overdue', item: 'Spaet', target: 'Lokale Platte' },
        ],
      });
    });

    it('names the disk missed longest when two are missing', async () => {
      const first = usbDisk('2026-11-30T02:00:00.000Z');
      const second = targets.add({ name: 'Zweite Platte', kind: 'usb', location: path.join(dir, 'mnt', 'disks', 'zwei'), repoId: 'v'.repeat(64) });
      targets.setMissedAt(second.id, '2026-11-25T02:00:00.000Z');
      const docs = folder('Dokumente');
      tick(docs, first, second);
      backedUp(docs, first, '2026-11-29T02:00:00.000Z', 1);
      backedUp(docs, second, '2026-11-24T02:00:00.000Z', 1);
      expect((await read()).status.reasons[0]).toMatchObject({ code: 'usb_missing', target: 'Zweite Platte', days: 6 });
    });

    it('is a warning also before the first backup: the disk was never there when it was due', async () => {
      const disk = usbDisk('2026-12-01T02:00:00.000Z');
      const docs = ticking('Dokumente', disk);
      expect(await states(docs)).toEqual([['USB-Platte', 'usb_missing']]);
      expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'usb_missing', target: 'USB-Platte', days: 0 }] });
    });

    it('is ok again once nothing is missed', async () => {
      const disk = usbDisk('2026-11-30T02:00:00.000Z');
      const docs = ticking('Dokumente', disk);
      backedUp(docs, disk, '2026-12-01T02:00:00.000Z', 1);
      targets.setMissedAt(disk.id, null);
      expect(await states(docs)).toEqual([['USB-Platte', 'ok']]);
      expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
    });
  });

  it('shows the running backup', async () => {
    const run: LiveRun = { id: 'lauf-1', itemName: 'Dokumente', itemIndex: 2, itemCount: 7, percent: 0.43, waiting: 1 };
    events.emit({ type: 'run', run });
    expect((await read()).running).toEqual(run);
    events.emit({ type: 'run', run: null });
    expect((await read()).running).toBeNull();
  });
});

describe('waiting for the disk', () => {
  /** Everything the tests hold; released after each, so that no file access stays counted as hanging. */
  let gates: (() => void)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const release of gates) release();
    gates = [];
    await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
  });

  /** A timer the test fires itself; it records the time asked for. */
  function manualTimer() {
    const pending = new Map<() => void, number>();
    const requested: number[] = [];
    return {
      setTimer: (callback: () => void, ms: number) => {
        requested.push(ms);
        pending.set(callback, ms);
        return () => {
          pending.delete(callback);
        };
      },
      fire: () => {
        const due = [...pending.keys()];
        pending.clear();
        for (const callback of due) callback();
      },
      asked: () => [...pending.values()],
      /** Every time asked for so far, of stopped and fired timers too. */
      requested: () => [...requested],
    };
  }

  /** Holds every call of `fsp[name]` for `target` until released; counts how often it began. */
  function holdCalls(name: 'stat' | 'realpath', target: string) {
    const original = fsp[name].bind(fsp) as (...args: unknown[]) => Promise<unknown>;
    const gate = Promise.withResolvers<void>();
    gates.push(() => gate.resolve());
    let begun = 0;
    vi.spyOn(fsp, name).mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      if (p === target) {
        begun += 1;
        await gate.promise;
      }
      return original(p, ...rest);
    }) as never);
    return { release: () => gate.resolve(), begun: () => begun };
  }

  /** Holds every look at `folder` with stat until released; counts how often it began. */
  const holdStat = (folder: string) => holdCalls('stat', folder);

  /** Resolves once the entries of `folder` were read `times` times and everything waiting on it ran. */
  function watchReads() {
    const readDirents = dirents.readDirents;
    const done: string[] = [];
    let wake: (() => void)[] = [];
    vi.spyOn(dirents, 'readDirents').mockImplementation(async (p) => {
      const entries = await readDirents(p);
      done.push(p);
      const waiting = wake;
      wake = [];
      for (const resolve of waiting) resolve();
      return entries;
    });
    return async (folder: string, times = 1): Promise<void> => {
      while (done.filter((p) => p === folder).length < times) await new Promise<void>((resolve) => wake.push(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };
  }

  it('shows a folder whose check does not settle in time as unknown, and completes the others', async () => {
    const disk = target('Lokale Platte');
    const slow = ticking('Langsam', disk, ['a']);
    const fast = ticking('Schnell', disk, ['b']);
    backedUp(slow, disk, '2026-12-01T03:00:00.000Z', 1000);
    backedUp(fast, disk, '2026-12-01T04:00:00.000Z', 2000);
    const held = holdStat(slow.ref);
    const readOf = watchReads();
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer });
    const answer = waiting.getOverview(now);
    await readOf(fast.ref);
    expect(timer.asked()).toEqual([3000]);
    timer.fire();
    const o = await answer;
    expect(o.areas[0]!.items.map((i) => [i.name, i.subfolders, i.sourceMissing, i.sizeBytes])).toEqual([
      ['Langsam', null, false, 1000],
      ['Schnell', { selected: 1, total: 1 }, false, 2000],
    ]);
    // Unknown is not missing: the state stays ok, and what the store knows still counts.
    expect(o.status).toMatchObject({ health: 'ok', lastBackupAt: '2026-12-01T04:00:00.000Z', nextBackupAt: null, protectedBytes: 3000, targetCount: 1 });
    expect(held.begun()).toBe(1);
    held.release();
    await readOf(slow.ref);
  });

  it('starts the check of a hanging folder once, and anew after it answered', async () => {
    const slow = folder('Langsam', ['a']);
    const held = holdStat(slow.ref);
    const readOf = watchReads();
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer, folderWaitMs: 50 });
    const first = waiting.getOverview(now);
    await vi.waitFor(() => expect(timer.asked()).toEqual([50]));
    timer.fire();
    expect((await first).areas[0]!.items[0]!.subfolders).toBeNull();
    // Its wait ran out once: the second overview waits for it no more.
    expect((await waiting.getOverview(now)).areas[0]!.items[0]!.subfolders).toBeNull();
    expect(timer.requested()).toEqual([50]);
    expect(held.begun()).toBe(1);
    held.release();
    await readOf(slow.ref);
    // The held check has answered and is over; the next overview looks again.
    const later = waiting.getOverview(now);
    expect((await later).areas[0]!.items[0]!.subfolders).toEqual({ selected: 1, total: 1 });
    expect(held.begun()).toBe(2);
    expect(timer.asked()).toEqual([]);
  });

  it('stops its timer once every folder answered, and needs none without entries', async () => {
    folder('Dokumente');
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer });
    expect((await waiting.getOverview(now)).areas[0]!.items[0]!.subfolders).toEqual({ selected: 0, total: 0 });
    expect(timer.asked()).toEqual([]);
    items.remove(items.list()[0]!.id);
    const asked = vi.fn(timer.setTimer);
    await createRealOverview({ ...deps(), setTimer: asked }).getOverview(now);
    expect(asked).not.toHaveBeenCalled();
  });

  it('resolves the real path of the shares once per overview and looks at each folder once', async () => {
    const folders = [folder('A', ['x']), folder('B'), folder(path.join('C', 'tief'))];
    const realpath = vi.spyOn(fsp, 'realpath');
    const stat = vi.spyOn(fsp, 'stat');
    const readdir = vi.spyOn(dirents, 'readDirents');
    const lstat = vi.spyOn(fsp, 'lstat');
    await read();
    const count = (spy: { mock: { calls: unknown[][] } }, p: string) => spy.mock.calls.filter(([q]) => q === p).length;
    expect(count(realpath, shares)).toBe(1);
    for (const { ref } of folders) {
      expect([count(realpath, ref), count(stat, ref), count(readdir, ref)], ref).toEqual([1, 1, 1]);
      expect(count(lstat, path.join(ref, SKIP_MARKER)), ref).toBe(1);
    }
    expect(stat.mock.calls).toHaveLength(3);
    expect(readdir.mock.calls).toHaveLength(3);
  });

  it('does not wait again for a check whose wait ran out', async () => {
    const slow = folder('Langsam', ['a']);
    const held = holdStat(slow.ref);
    const readOf = watchReads();
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer, folderWaitMs: 50 });
    const first = waiting.getOverview(now);
    await vi.waitFor(() => expect(timer.asked()).toEqual([50]));
    timer.fire();
    expect((await first).areas[0]!.items[0]!.subfolders).toBeNull();

    const second = waiting.getOverview(now);
    expect(timer.asked()).toEqual([]);
    expect((await second).areas[0]!.items[0]!.subfolders).toBeNull();
    expect(timer.requested()).toEqual([50]);

    held.release();
    await readOf(slow.ref);
    // The check has ended: the next overview begins a new one and waits for it again.
    const third = waiting.getOverview(now);
    await vi.waitFor(() => expect(timer.requested()).toEqual([50, 50]));
    expect((await third).areas[0]!.items[0]!.subfolders).toEqual({ selected: 1, total: 1 });
    expect(held.begun()).toBe(2);
    expect(timer.asked()).toEqual([]);
  });

  it('reuses a realpath of the shares that is still pending', async () => {
    const a = folder('A', ['x']);
    const held = holdCalls('realpath', shares);
    const readOf = watchReads();
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer, folderWaitMs: 50 });
    const first = waiting.getOverview(now);
    await vi.waitFor(() => expect(timer.asked()).toEqual([50]));
    expect(held.begun()).toBe(1);
    timer.fire();
    expect((await first).areas[0]!.items[0]!.subfolders).toBeNull();

    // A new entry, whose check needs the real path of the shares while it is still pending.
    const b = folder('B', ['y']);
    const second = waiting.getOverview(now);
    await vi.waitFor(() => expect(timer.asked()).toEqual([50]));
    timer.fire();
    expect((await second).areas[0]!.items.map((item) => item.subfolders)).toEqual([null, null]);
    expect(held.begun()).toBe(1);

    held.release();
    await readOf(a.ref);
    await readOf(b.ref);
    // Settled, it is not kept: the next overview resolves it anew.
    const third = await waiting.getOverview(now);
    expect(third.areas[0]!.items.map((item) => item.subfolders)).toEqual([{ selected: 1, total: 1 }, { selected: 1, total: 1 }]);
    expect(held.begun()).toBe(2);
  });

  it('answers unknown at once while HANGING_FILE_CALLS_MAX file accesses hang', async () => {
    const docs = folder('Dokumente', ['Steuer']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gate = Promise.withResolvers<void>();
    gates.push(() => gate.resolve());
    const hanging = Array.from({ length: HANGING_FILE_CALLS_MAX }, () => fileCall(() => gate.promise));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
    const stat = vi.spyOn(fsp, 'stat');
    const realpath = vi.spyOn(fsp, 'realpath');
    const timer = manualTimer();
    const waiting = createRealOverview({ ...deps(), setTimer: timer.setTimer });
    // Never fired: the answer comes without the wait.
    const [shown] = (await waiting.getOverview(now)).areas[0]!.items;
    expect(shown).toMatchObject({ id: docs.id, subfolders: null, sourceMissing: false });
    expect(stat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all(hanging);
    expect(hangingFileCalls()).toBe(0);
    // Free again: the next overview looks at the folder.
    expect((await waiting.getOverview(now)).areas[0]!.items[0]!.subfolders).toEqual({ selected: 1, total: 1 });
  });
});

describe('the next backup of the overview', () => {
  const next = async () => (await read()).status.nextBackupAt;
  const DAILY = { kind: 'daily', time: '03:00' } as const;
  let savedZone: string | undefined;
  let disk: Target;
  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    disk = target('Lokale Platte');
  });
  afterEach(() => {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('is null for a target backed up only by hand', async () => {
    ticking('Dokumente', disk);
    targets.setSchedule(disk.id, { kind: 'manual' }, '2026-12-02T02:00:00.000Z');
    expect(await next()).toBeNull();
  });

  it('is null while no entry is switched on', async () => {
    const item = ticking('Dokumente', disk);
    items.update(item.id, { enabled: false });
    targets.setSchedule(disk.id, DAILY, '2026-12-02T02:00:00.000Z');
    expect(await next()).toBeNull();
  });

  it('is the stored due time', async () => {
    ticking('Dokumente', disk);
    targets.setSchedule(disk.id, DAILY, '2026-12-03T02:00:00.000Z');
    expect(await next()).toBe('2026-12-03T02:00:00.000Z');
  });

  it('is worked out from the schedule when none is stored', async () => {
    ticking('Dokumente', disk);
    targets.setSchedule(disk.id, DAILY, null);
    expect(await next()).toBe('2026-12-02T02:00:00.000Z');
  });

  it('is now for a due time in the past', async () => {
    ticking('Dokumente', disk);
    targets.setSchedule(disk.id, DAILY, '2026-11-28T02:00:00.000Z');
    expect(await next()).toBe('2026-12-01T12:00:00.000Z');
  });

  it('follows the overall schedule for a target without a rhythm of its own', async () => {
    ticking('Dokumente', disk);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify(DAILY));
    expect(await next()).toBe('2026-12-02T02:00:00.000Z');
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'manual' }));
    expect(await next()).toBeNull();
  });
});

describe('the area docker of the overview', () => {
  const appdata = (name: string): string => path.join(dir, 'mnt', 'user', 'appdata', name);
  const mountOf = (name: string) => {
    fs.mkdirSync(appdata(name), { recursive: true });
    return { name, mounts: [{ type: 'bind', source: appdata(name), destination: '/config', rw: true }] };
  };
  let fake: FakeDocker;
  let containers: ContainerStore;
  let catalog: DockerCatalog;

  function setUp(inits: { name: string; state?: 'running' | 'paused' | 'exited' }[], ownName?: string): void {
    fake = new FakeDocker({ containers: inits.map((init) => ({ ...init, ...mountOf(init.name) })), ownName });
    containers = new ContainerStore(db);
    catalog = new DockerCatalog({
      engine: fake, containers, items, dataRoot: path.join(dir, 'mnt'), templatesDir: path.join(dir, 'templates-user'),
      marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    overview = createRealOverview({ ...deps(), docker: catalog });
  }

  /** The container has a row and is switched on, ticking the target. */
  function switchedOn(name: string, at: Target): Item {
    const row = containers.ensureItem(name);
    return items.update(row.id, { enabled: true, targetIds: [at.id] });
  }

  /** A target of OneDrive whose sign-in expired. */
  function expiredDrive(): Target {
    const added = targets.add({
      name: 'OneDrive', kind: 'onedrive', repoId: 'o'.repeat(64), signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    targets.setSignin(added.id, 'expired');
    return targets.get(added.id)!;
  }

  const dockerArea = async () => (await read()).areas[1]!;

  it('lists the containers by name with their facts, and the folders as before', async () => {
    const disk = target('Lokale Platte');
    setUp([{ name: 'nextcloud' }, { name: 'mariadb' }], 'unraid-backup');
    const row = switchedOn('nextcloud', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 6000);
    const area = await dockerArea();
    expect(area.items.map((i) => [i.name, i.enabled, i.id === `docker:${i.name}`])).toEqual([
      ['mariadb', false, true], ['nextcloud', true, false], ['unraid-backup', false, true],
    ]);
    const nextcloud = area.items.find((i) => i.name === 'nextcloud')!;
    expect(nextcloud).toMatchObject({
      id: row.id, sizeBytes: 6000, lastBackupAt: '2026-12-01T03:00:00.000Z', lastDurationSeconds: 42, path: null, targetIds: [disk.id],
      container: { state: 'running', own: false, configured: true, isNew: false },
    });
    expect(nextcloud.pairs.map((p) => p.targetName)).toEqual(['Lokale Platte']);
    expect(nextcloud.container!.paths[0]).toMatchObject({ destination: '/config', status: 'readable', ticked: true });
    // Etappe 16: a container's exclusions are in its facts, never as excludedPaths.
    expect(nextcloud.container!.excluded).toEqual([]);
    expect(area.items.every((i) => !('excludedPaths' in i))).toBe(true);
    expect(area.items.find((i) => i.name === 'unraid-backup')!.container).toMatchObject({ own: true });
    expect(area.docker).toEqual({
      access: 'ok', apiVersion: '1.43', templates: 'not_mounted', intro: false, newNames: ['mariadb'], suggestions: 0, setAside: [],
    });
    expect(area.targets.map((t) => t.id)).toEqual([disk.id]);
    expect((await read()).status).toMatchObject({ health: 'ok', protectedBytes: 6000, targetCount: 1 });
  });

  it('keeps a switched-on container that docker no longer lists, as gone', async () => {
    const disk = target('Lokale Platte');
    setUp([{ name: 'nextcloud' }]);
    switchedOn('nextcloud', disk);
    fake.remove('nextcloud');
    const area = await dockerArea();
    expect(area.items).toHaveLength(1);
    expect(area.items[0]!.container).toMatchObject({ state: 'gone', paths: [] });
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'container_gone', name: 'nextcloud' });
  });

  it('reason container_start_failed before failed and before signin_expired', async () => {
    const drive1 = expiredDrive();
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    failed(docs, disk);
    setUp([{ name: 'nextcloud', state: 'exited' }]);
    const row = switchedOn('nextcloud', drive1);
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'signin_expired' });
    containers.markStartFailed(row.id, '2026-12-01T10:00:00.000Z');
    const o = await read();
    expect(o.status).toMatchObject({
      health: 'error',
      reasons: [
        { code: 'container_start_failed', name: 'nextcloud', itemId: row.id },
        { code: 'signin_expired', target: 'OneDrive' },
        { code: 'failed', item: 'Dokumente', target: 'Lokale Platte' },
      ],
    });
    expect(o.areas[1]!.items[0]!.container!.startFailedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('reason container_start_failed is cleared as soon as the catalog sees the container running, not while it is exited (ED14)', async () => {
    const disk = target('Lokale Platte');
    setUp([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb' }]);
    const off = switchedOn('nextcloud', disk);
    const on = switchedOn('mariadb', disk);
    containers.markStartFailed(off.id, '2026-12-01T10:00:00.000Z');
    containers.markStartFailed(on.id, '2026-12-01T10:00:00.000Z');
    const o = await read();
    expect(o.status).toMatchObject({ health: 'error', reasons: [{ code: 'container_start_failed', name: 'nextcloud' }] });
    expect(containers.settings(on.id)!.startFailedAt).toBeNull();
    expect(containers.settings(off.id)!.startFailedAt).not.toBeNull();
    fake.startOutside('nextcloud');
    catalog.dropCache();
    const again = await read();
    expect(again.status.reasons.map((r) => r.code)).not.toContain('container_start_failed');
    expect(containers.settings(off.id)!.startFailedAt).toBeNull();
  });

  it('reason docker_unreachable only with a switched-on container', async () => {
    const disk = target('Lokale Platte');
    setUp([{ name: 'nextcloud' }]);
    fake.setAccess('no_access');
    expect((await read()).status).toMatchObject({ health: 'idle', reasons: [] });
    switchedOn('nextcloud', disk);
    expect((await read()).status).toMatchObject({ health: 'error', reasons: [{ code: 'docker_unreachable' }] });
    fake.setAccess('own_unknown');
    catalog.dropCache();
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'docker_unreachable' });
  });

  it('reason container_gone and container_paused are warnings', async () => {
    const disk = target('Lokale Platte');
    setUp([{ name: 'nextcloud' }, { name: 'mariadb' }]);
    const a = switchedOn('nextcloud', disk);
    backedUp(a, disk, '2026-12-01T03:00:00.000Z', 100);
    fake.pause('nextcloud');
    expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'container_paused', name: 'nextcloud' }] });
    fake.startOutside('nextcloud');
    catalog.dropCache();
    expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
    fake.remove('nextcloud');
    catalog.dropCache();
    expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'container_gone', name: 'nextcloud' }] });
  });

  it('new switched-off containers do not change the health', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    setUp([{ name: 'nextcloud' }]);
    await read();
    const before = (await read()).status;
    fake.setAccess('ok');
    const second = new FakeDocker({ containers: [mountOf('nextcloud'), mountOf('plex')] });
    catalog = new DockerCatalog({
      engine: second, containers, items, dataRoot: path.join(dir, 'mnt'), templatesDir: path.join(dir, 'templates-user'),
      marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    overview = createRealOverview({ ...deps(), docker: catalog });
    const o = await read();
    expect(o.areas[1]!.docker!.newNames).toEqual(['plex']);
    expect(o.areas[1]!.items.find((i) => i.name === 'plex')!.container!.isNew).toBe(true);
    expect(o.status).toEqual(before);
    expect(o.status.health).toBe('ok');
  });

  it('answers with the stored rows while docker is slow, and does not hold up the folders', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    const hang = new FakeDocker({ containers: [mountOf('nextcloud')], sleep: () => new Promise<void>(() => {}) });
    hang.failNext('list', 'hang', 100);
    containers = new ContainerStore(db);
    switchedOn('nextcloud', disk);
    catalog = new DockerCatalog({
      engine: hang, containers, items, dataRoot: path.join(dir, 'mnt'), templatesDir: path.join(dir, 'templates-user'),
      marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    overview = createRealOverview({ ...deps(), docker: catalog });
    const o = await read();
    expect(o.areas[0]!.items[0]!.subfolders).toEqual({ selected: 0, total: 0 });
    expect(o.areas[1]!.docker).toMatchObject({ access: 'unreachable' });
    expect(o.areas[1]!.items.map((i) => [i.name, i.container!.state])).toEqual([['nextcloud', 'unknown']]);
    expect(o.status.reasons[0]).toMatchObject({ code: 'docker_unreachable' });
  });
});

describe('the area vms of the overview', () => {
  const SECRET = 'ub-test-geheim-1';
  const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
  const U2 = '7b2e9d14-0a6c-4f38-b5d1-2c8e4a6f3d02';
  const U3 = 'c4d8e6a0-1b3f-4a79-8e5c-9d0b2f7a6e03';
  const U4 = '0a1b2c3d-0000-4000-8000-000000000004';
  let fake: FakeVm;
  let vms: VmStore;
  let catalog: VmCatalog;

  function vm(uuid: string, name: string, state: FakeVmInit['state'] = 'running'): FakeVmInit {
    const file = path.join(dir, 'mnt', 'user', 'domains', name, 'vdisk1.img');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(4096, 1));
    const xml = `<domain type='kvm'><name>${name}</name><uuid>${uuid}</uuid><os><type arch='x86_64' machine='pc-q35-9.2'>hvm</type></os>
<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${file.replaceAll('\\', '/')}'/><target dev='vda' bus='virtio'/></disk>
<graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;
    return { uuid, name, state, xml };
  }

  /** libvirt with the VMs, read afresh on every overview (no cache), and the overview with the catalog. */
  function setUp(inits: FakeVmInit[], legacyMount = false): void {
    fake = new FakeVm({ vms: inits, serverRoot: path.join(dir, 'server') });
    vms = new VmStore(db, items, areas, settings);
    catalog = new VmCatalog({
      engine: fake, vms, items, pairs, targets, dataRoot: path.join(dir, 'mnt'), marked: () => [],
      limits: { ...VM_LIMITS, listWaitMs: 1_000, virshCallMs: 1_000, listCacheMs: 0, descriptionCacheMs: 0 }, legacyMount,
    });
    overview = createRealOverview({ ...deps(), vm: { catalog } });
  }

  /** The VM has a row and is switched on, ticking the target. */
  function switchedOn(uuid: string, name: string, at: Target): Item {
    const row = vms.ensureItem(uuid, name);
    return items.update(row.id, { enabled: true, targetIds: [at.id] });
  }

  const vmArea = async () => (await read()).areas[2]!;

  it('rows without item have id vm:<uuid>', async () => {
    const disk = target('Lokale Platte');
    areas.setDefaultTargets('vms', [disk.id]);
    setUp([vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server', 'shut off')]);
    const row = switchedOn(U2, 'Ubuntu Server', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 42_000);
    const area = await vmArea();
    expect(area.items.map((i) => [i.name, i.id, i.enabled])).toEqual([['Ubuntu Server', row.id, true], ['Windows 11', `vm:${U1}`, false]]);
    expect(area.items[1]).toMatchObject({
      subfolders: null, sizeBytes: null, lastBackupAt: null, path: null, targetIds: [disk.id], pairs: [], formerTargets: [], retention: null,
      vm: { uuid: U1, state: 'running', configured: false },
    });
    expect(area.items[0]).toMatchObject({
      sizeBytes: 42_000, lastBackupAt: '2026-12-01T03:00:00.000Z', path: null, targetIds: [disk.id],
      vm: { uuid: U2, state: 'off', configured: true },
    });
    // Not the first look (there is a row): Windows 11 is new, and the first row ended the introduction.
    expect(area.vms).toEqual({ access: 'ok', intro: false, newNames: ['Windows 11'], legacyMount: false });
    expect(area.targets.map((t) => t.id)).toEqual([disk.id]);
    // A VM with a row counts like a folder: its size, its target.
    expect((await read()).status).toMatchObject({ health: 'ok', protectedBytes: 42_000, targetCount: 1, reasons: [] });
    expect(JSON.stringify(await read())).not.toContain(SECRET);
  });

  it('reason vm_restore_incomplete is an error', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11')]);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
    vms.markRestoreIncomplete(row.id, '2026-12-01T10:00:00.000Z');
    expect((await read()).status).toMatchObject({ health: 'error', reasons: [{ code: 'vm_restore_incomplete', name: 'Windows 11' }] });
    // Also while it is switched off: the app does not back it up until the owner says it is done.
    items.update(row.id, { enabled: false });
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'vm_restore_incomplete', name: 'Windows 11' });
  });

  it('reason vm_start_failed is an error', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11', 'shut off')]);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    vms.markStartFailed(row.id, '2026-12-01T10:00:00.000Z');
    const o = await read();
    expect(o.status).toMatchObject({ health: 'error', reasons: [{ code: 'vm_start_failed', name: 'Windows 11' }] });
    expect(o.areas[2]!.items[0]!.vm!.startFailedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('reason libvirt_unreachable is an error', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11')]);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    fake.setAccess('no_socket');
    const o = await read();
    expect(o.status).toMatchObject({ health: 'error', reasons: [{ code: 'libvirt_unreachable' }] });
    expect(o.areas[2]!.vms!.access).toBe('no_socket');
    expect(o.areas[2]!.items.map((i) => [i.id, i.vm!.state])).toEqual([[row.id, 'unknown']]);
  });

  it('reason vm_gone is a warning', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11')]);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    fake.set(U1, 'gone');
    const o = await read();
    expect(o.status).toMatchObject({ health: 'warning', reasons: [{ code: 'vm_gone', name: 'Windows 11' }] });
    expect(o.areas[2]!.items.map((i) => [i.id, i.vm!.state])).toEqual([[row.id, 'gone']]);
    // A gone VM that is switched off says nothing (only that nothing is switched on now).
    items.update(row.id, { enabled: false });
    expect((await read()).status.reasons.map((r) => r.code)).toEqual(['nothing_on']);
  });

  it('reason vm_paused is a warning, for a paused VM and for one that sleeps', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11', 'paused')]);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'vm_paused', name: 'Windows 11' }] });
    fake.set(U1, { state: 'pmsuspended' });
    expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'vm_paused', name: 'Windows 11' }] });
    fake.set(U1, { state: 'running' });
    expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
  });

  it('rank by Design 3.2: every error before every warning, a paused container never before a failed pair (ZD4)', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    failed(docs, disk);
    // A paused container: the weakest of the reasons of Docker.
    const appdata = path.join(dir, 'mnt', 'user', 'appdata', 'nextcloud');
    fs.mkdirSync(appdata, { recursive: true });
    const docker = new FakeDocker({ containers: [{ name: 'nextcloud', mounts: [{ type: 'bind', source: appdata, destination: '/config', rw: true }] }] });
    const containers = new ContainerStore(db);
    const dockerCatalog = new DockerCatalog({
      engine: docker, containers, items, dataRoot: path.join(dir, 'mnt'), templatesDir: path.join(dir, 'templates-user'),
      marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    items.update(containers.ensureItem('nextcloud').id, { enabled: true, targetIds: [disk.id] });
    docker.pause('nextcloud');
    setUp([vm(U1, 'Alpha'), vm(U2, 'Beta', 'shut off'), vm(U3, 'Gamma', 'paused'), vm(U4, 'Delta')]);
    overview = createRealOverview({ ...deps(), docker: dockerCatalog, vm: { catalog } });
    const incomplete = switchedOn(U1, 'Alpha', disk);
    const startFailed = switchedOn(U2, 'Beta', disk);
    switchedOn(U3, 'Gamma', disk);
    const gone = switchedOn(U4, 'Delta', disk);
    vms.markRestoreIncomplete(incomplete.id, '2026-12-01T10:00:00.000Z');
    vms.markStartFailed(startFailed.id, '2026-12-01T10:00:00.000Z');
    fake.set(U4, 'gone');

    const named = async () => (await read()).status.reasons.map((r) => [r.code, 'name' in r ? r.name : 'item' in r ? r.item : null]);
    expect(await named()).toEqual([
      ['vm_restore_incomplete', 'Alpha'], ['vm_start_failed', 'Beta'], ['failed', 'Dokumente'],
      ['vm_gone', 'Delta'], ['container_paused', 'nextcloud'], ['vm_paused', 'Gamma'],
    ]);
    expect((await read()).status.health).toBe('error');
    // libvirt not answering: an error after the failed pair; the VMs' states are unknown then.
    fake.setAccess('unreachable');
    expect((await named()).map(([code]) => code)).toEqual([
      'vm_restore_incomplete', 'vm_start_failed', 'failed', 'libvirt_unreachable', 'container_paused',
    ]);
    fake.setAccess('ok');
    docker.startOutside('nextcloud');
    dockerCatalog.dropCache();
    vms.markRestoreIncomplete(incomplete.id, null);
    vms.markStartFailed(startFailed.id, null);
    expect(await named()).toEqual([['failed', 'Dokumente'], ['vm_gone', 'Delta'], ['vm_paused', 'Gamma']]);
    items.update(gone.id, { enabled: false });
    pairs.update(docs.id, disk.id, { lastResult: 'ok' });
    expect((await read()).status).toMatchObject({ health: 'warning', reasons: [{ code: 'vm_paused', name: 'Gamma' }] });
    fake.set(U3, { state: 'running' });
    expect((await read()).status.reasons).toEqual([]);
  });

  it('an expired sign-in, an error, comes before a paused VM, a warning', async () => {
    const drive = targets.add({
      name: 'OneDrive', kind: 'onedrive', repoId: 'o'.repeat(64), signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    targets.setSignin(drive.id, 'expired');
    setUp([vm(U1, 'Windows 11', 'paused')]);
    switchedOn(U1, 'Windows 11', targets.get(drive.id)!);
    expect((await read()).status).toMatchObject({
      health: 'error', reasons: [{ code: 'signin_expired', target: 'OneDrive' }, { code: 'vm_paused', name: 'Windows 11' }],
    });
  });

  it('libvirt_unreachable only when a VM is switched on', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    setUp([vm(U1, 'Windows 11'), vm(U2, 'Ubuntu Server')]);
    const row = vms.ensureItem(U1, 'Windows 11');
    fake.setAccess('no_access');
    expect((await read()).status).toMatchObject({ health: 'ok', reasons: [] });
    items.update(row.id, { enabled: true, targetIds: [disk.id] });
    expect((await read()).status).toMatchObject({ health: 'error', reasons: [{ code: 'libvirt_unreachable' }] });
  });

  it('new switched-off VMs change nothing', async () => {
    const disk = target('Lokale Platte');
    const docs = ticking('Dokumente', disk);
    backedUp(docs, disk, '2026-12-01T03:00:00.000Z', 100);
    const before = (await read()).status;
    setUp([vm(U1, 'Windows 11')]);
    // The first look marks Windows 11 as seen; Ubuntu Server comes later and is new.
    await read();
    const file = path.join(dir, 'new.xml');
    fs.writeFileSync(file, vm(U2, 'Ubuntu Server').xml);
    await fake.define(file);
    const o = await read();
    expect(o.areas[2]!.vms!.newNames).toEqual(['Ubuntu Server']);
    expect(o.areas[2]!.items.find((i) => i.name === 'Ubuntu Server')!.vm).toMatchObject({ isNew: true, configured: false, state: 'off' });
    expect(o.status).toEqual(before);
    expect(o.status.health).toBe('ok');
    // Nor while libvirt does not answer: without a switched-on VM no reason.
    fake.setAccess('unreachable');
    expect((await read()).status).toEqual(before);
  });

  it('legacyMount changes nothing in status', async () => {
    const disk = target('Lokale Platte');
    setUp([vm(U1, 'Windows 11')], false);
    const row = switchedOn(U1, 'Windows 11', disk);
    backedUp(row, disk, '2026-12-01T03:00:00.000Z', 100);
    const without = await read();
    setUp([vm(U1, 'Windows 11')], true);
    const withMount = await read();
    expect(withMount.areas[2]!.vms!.legacyMount).toBe(true);
    expect(without.areas[2]!.vms!.legacyMount).toBe(false);
    expect(withMount.status).toEqual(without.status);
    expect(withMount.status).toMatchObject({ health: 'ok', reasons: [] });
  });
});

describe('the copies in the overview', () => {
  const U1 = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
  const SID = 'd'.repeat(64);
  let fake: FakeDocker;
  let containers: ContainerStore;
  let catalog: DockerCatalog;
  let vmFake: FakeVm;
  let vmCatalog: VmCatalog;
  let size: ReturnType<typeof vi.fn<(source: Target, id: string, opts?: { waitMs?: number }) => Promise<number | null>>>;
  let q: Target;
  let t: Target;
  let nextcloud: Item;

  const copyDeps = () => ({ targets, pairs, schedule: (x: Target) => effectiveSchedule(x, defaultSchedule(settings)), sizes: { size } });
  const area = async (index: number) => (await read()).areas[index]!;

  /** A container Nextcloud, ticking the local disk (the source) and the Storage Box; both with a state. */
  function setUp(withCopy: boolean, withVm = false): void {
    const appdata = path.join(dir, 'mnt', 'user', 'appdata', 'nextcloud');
    fs.mkdirSync(appdata, { recursive: true });
    fake = new FakeDocker({
      containers: [{ name: 'nextcloud', mounts: [{ type: 'bind', source: appdata, destination: '/config', rw: true }] }],
      ownName: 'unraid-backup',
    });
    containers = new ContainerStore(db);
    catalog = new DockerCatalog({
      engine: fake, containers, items, dataRoot: path.join(dir, 'mnt'), templatesDir: path.join(dir, 'templates-user'),
      marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    q = target('Lokale Platte');
    t = target('Storage Box', 'storagebox');
    const row = containers.ensureItem('nextcloud');
    nextcloud = items.update(row.id, { enabled: true, targetIds: [q.id, t.id] });
    const vmDeps: { vm?: { catalog: VmCatalog } } = {};
    if (withVm) {
      const file = path.join(dir, 'mnt', 'user', 'domains', 'Windows 11', 'vdisk1.img');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(4096, 1));
      const xml = `<domain type='kvm'><name>Windows 11</name><uuid>${U1}</uuid><os><type arch='x86_64' machine='pc-q35-9.2'>hvm</type></os>
<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${file.replaceAll('\\', '/')}'/><target dev='vda' bus='virtio'/></disk></devices></domain>`;
      vmFake = new FakeVm({ vms: [{ uuid: U1, name: 'Windows 11', state: 'running', xml }], serverRoot: path.join(dir, 'server') });
      vmCatalog = new VmCatalog({
        engine: vmFake, vms: new VmStore(db, items, areas, settings), items, pairs, targets, dataRoot: path.join(dir, 'mnt'), marked: () => [],
        limits: { ...VM_LIMITS, listWaitMs: 1_000, virshCallMs: 1_000, listCacheMs: 0, descriptionCacheMs: 0 }, legacyMount: false,
      });
      vmDeps.vm = { catalog: vmCatalog };
    }
    size = vi.fn(async () => 5_000_000);
    overview = createRealOverview({ ...deps(), docker: catalog, ...vmDeps, ...(withCopy ? { copy: copyDeps() } : {}) });
  }

  /** The source holds a state of the container; the box got its state by a copy at the time. */
  function copied(time = '2026-12-01T03:00:00.000Z'): void {
    backedUp(nextcloud, q, time, 100);
    pairs.ensure(nextcloud.id, t.id);
    pairs.update(nextcloud.id, t.id, { lastResult: 'ok', lastSuccessAt: time, lastSnapshotId: SID, firstComplete: true });
    pairs.setCopied(nextcloud.id, t.id, { targetId: q.id, stateAt: time });
  }

  it('every pair has copiedFrom; every container and VM has copy', async () => {
    setUp(true, true);
    copied();
    const item = (await area(1)).items.find((i) => i.name === 'nextcloud')!;
    expect(item.pairs.map((p) => [p.targetName, p.copiedFrom])).toEqual([
      ['Lokale Platte', null], ['Storage Box', { targetName: 'Lokale Platte', stateAt: '2026-12-01T03:00:00.000Z' }],
    ]);
    expect(item.copy).toEqual({ sourceTargetId: q.id, firstCopies: [], mismatched: [], rarerSource: [] });
    const machine = (await area(2)).items[0]!;
    expect(machine.copy).toMatchObject({ sourceTargetId: null, firstCopies: [] });
    expect((await area(0)).items.every((i) => i.copy === undefined)).toBe(true);
  });

  it('without copy deps copiedFrom is null and no item has copy', async () => {
    setUp(false, true);
    copied();
    const item = (await area(1)).items.find((i) => i.name === 'nextcloud')!;
    expect(item.pairs.map((p) => p.copiedFrom)).toEqual([null, null]);
    expect(item.copy).toBeUndefined();
    expect((await area(2)).items.every((i) => i.copy === undefined)).toBe(true);
    expect(size).not.toHaveBeenCalled();
  });

  it('a failed copy is red with copy: true in the reason', async () => {
    setUp(true);
    copied();
    pairs.update(nextcloud.id, t.id, { lastResult: 'error' });
    const o = await read();
    expect(o.status.health).toBe('error');
    expect(o.status.reasons[0]).toMatchObject({ code: 'failed', item: 'nextcloud', target: 'Storage Box', copy: true });
  });

  it('a failed pair at the source has no copy flag', async () => {
    setUp(true);
    copied();
    pairs.update(nextcloud.id, q.id, { lastResult: 'error' });
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'failed', item: 'nextcloud', target: 'Lokale Platte', copy: false });
  });

  it('a first copy as first_upload, paused and stalled, with copy: true in firstUpload and upload_stalled', async () => {
    setUp(true);
    backedUp(nextcloud, q, '2026-12-01T03:00:00.000Z', 100);
    pairs.ensure(nextcloud.id, t.id);
    pairs.setUpload(nextcloud.id, t.id, { doneBytes: 10, totalBytes: 100, progressAt: '2026-11-30T12:00:00.000Z' });
    const pairOf = async () => (await area(1)).items.find((i) => i.name === 'nextcloud')!.pairs[1]!;
    let o = await read();
    expect((await pairOf()).state).toBe('first_upload_paused');
    expect(o.status.firstUpload).toMatchObject({ itemName: 'nextcloud', targetName: 'Storage Box', copy: true });

    vi.spyOn(events, 'current').mockReturnValue({
      id: 'r1', itemName: 'nextcloud', itemIndex: 1, itemCount: 1, percent: null, waiting: 0, targetName: 'Storage Box', firstUpload: true,
    });
    o = await read();
    expect((await pairOf()).state).toBe('first_upload');
    expect(o.status.firstUpload).toMatchObject({ copy: true });
    vi.restoreAllMocks();

    pairs.setUpload(nextcloud.id, t.id, { doneBytes: 10, totalBytes: 100, progressAt: '2026-11-28T11:00:00.000Z' });
    o = await read();
    expect((await pairOf()).state).toBe('first_upload_stalled');
    expect(o.status.reasons[0]).toMatchObject({ code: 'upload_stalled', item: 'nextcloud', target: 'Storage Box', days: 3, copy: true });
  });

  it('a first upload of a folder carries no copy flag', async () => {
    setUp(true);
    const box = t;
    const photos = ticking('Fotos', box);
    pairs.ensure(photos.id, box.id);
    pairs.setUpload(photos.id, box.id, { doneBytes: 10, totalBytes: 100, progressAt: '2026-11-30T12:00:00.000Z' });
    const o = await read();
    expect(o.status.firstUpload).toMatchObject({ itemName: 'Fotos' });
    expect(o.status.firstUpload).not.toHaveProperty('copy');
    pairs.setUpload(photos.id, box.id, { doneBytes: 10, totalBytes: 100, progressAt: '2026-11-28T11:00:00.000Z' });
    expect((await read()).status.reasons[0]).toMatchObject({ code: 'upload_stalled', item: 'Fotos', target: 'Storage Box', days: 3, copy: false });
  });

  it('overdue counts from the end of the last copy: the Sunday of Design 8 stays green', async () => {
    setUp(true);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    targets.setSchedule(t.id, { kind: 'weekdays', weekdays: [7], time: '04:00' }, null);
    // The state of Saturday 03:00, copied on Sunday 04:00 (the pair's success is the end of the copy).
    backedUp(nextcloud, q, '2026-11-28T03:00:00.000Z', 100);
    pairs.ensure(nextcloud.id, t.id);
    pairs.update(nextcloud.id, t.id, {
      lastResult: 'ok', lastSuccessAt: '2026-11-29T04:00:00.000Z', lastSnapshotId: SID, firstComplete: true,
    });
    pairs.setCopied(nextcloud.id, t.id, { targetId: q.id, stateAt: '2026-11-28T03:00:00.000Z' });
    const view = await overview.getOverview(new Date('2026-12-06T05:00:00.000Z'));
    const pair = view.areas[1]!.items.find((i) => i.name === 'nextcloud')!.pairs[1]!;
    expect(pair.state).toBe('ok');
    expect(pair.copiedFrom!.stateAt).toBe('2026-11-28T03:00:00.000Z');
    // Counted from the state's time it would be late.
    const late = await overview.getOverview(new Date('2026-12-07T06:00:00.000Z'));
    expect(late.areas[1]!.items.find((i) => i.name === 'nextcloud')!.pairs[1]!.state).toBe('overdue');
  });

  it('the overview waits at most COPY_SIZE_WAIT_MS for the sizes', async () => {
    setUp(true, true);
    backedUp(nextcloud, q, '2026-12-01T03:00:00.000Z', 100);
    const vmRow = new VmStore(db, items, areas, settings).ensureItem(U1, 'Windows 11');
    items.update(vmRow.id, { enabled: true, targetIds: [q.id, t.id] });
    backedUp(vmRow, q, '2026-12-01T03:00:00.000Z', 100);
    // The sizes never come: both are asked at once, each with the wait, and the overview ends when they answer null.
    const release: (() => void)[] = [];
    size.mockImplementation((_source, _id, opts) => new Promise((resolve) => {
      expect(opts).toEqual({ waitMs: COPY_SIZE_WAIT_MS });
      release.push(() => resolve(null));
    }));
    const asked = read();
    await vi.waitFor(() => expect(size).toHaveBeenCalledTimes(2));
    release.forEach((fn) => fn());
    const o = await asked;
    expect(o.areas[1]!.items.find((i) => i.name === 'nextcloud')!.copy!.firstCopies).toEqual([
      { targetId: t.id, sizeBytes: null, seconds: null },
    ]);
  });
});

describe('the rhythm of a kind in the overview (Etappe 9, Design 5)', () => {
  const DAILY = { kind: 'daily', time: '03:00' } as const;
  const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
  /** Sunday 6.12.2026 at 04:00 and Monday 7.12.2026 at 03:00 in Berlin (now is Tuesday 1.12.2026, 13:00 there). */
  const SUNDAY_0400_UTC = '2026-12-06T03:00:00.000Z';
  const MONDAY_0300_UTC = '2026-12-07T02:00:00.000Z';
  let savedZone: string | undefined;
  let kinds: TargetKindStore;
  let containers: ContainerStore;

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    kinds = new TargetKindStore(db);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify(DAILY));
  });
  afterEach(() => {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  /** The containers of the stand-in, each with one path below appdata; the overview reads them. */
  function withDocker(names: string[], over: { targetKinds?: TargetKindStore } = {}): OverviewProvider {
    const inits = names.map((name) => {
      const source = path.join(dir, 'mnt', 'user', 'appdata', name);
      fs.mkdirSync(source, { recursive: true });
      return { name, mounts: [{ type: 'bind' as const, source, destination: '/config', rw: true }] };
    });
    containers = new ContainerStore(db);
    const catalog = new DockerCatalog({
      engine: new FakeDocker({ containers: inits, ownName: 'unraid-backup' }), containers, items, dataRoot: path.join(dir, 'mnt'),
      templatesDir: path.join(dir, 'templates-user'), marked: () => [], limits: { ...DOCKER_LIMITS, listWaitMs: 30 }, pathWaitMs: 30,
    });
    const { targetKinds, ...rest } = deps();
    return createRealOverview({ ...rest, ...('targetKinds' in over ? over : { targetKinds }), docker: catalog });
  }

  /** The container has a row and is switched on, ticking the targets. */
  function switchedOn(name: string, ...at: Target[]): Item {
    const row = containers.ensureItem(name);
    return items.update(row.id, { enabled: true, targetIds: at.map((t) => t.id) });
  }

  const headOf = (area: { targets: { name: string; schedule: unknown; own: boolean; nextDueAt: string | null }[] }) =>
    area.targets.map((t) => [t.name, t.schedule, t.own, t.nextDueAt]);

  it('the head of the docker area names Lokale Platte sonntags 04:00, Storage Box sonntags 04:00; own is the target\'s or the kind\'s', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    overview = withDocker(['nextcloud']);
    switchedOn('nextcloud', disk, box);
    tick(folder('Dokumente'), disk);
    // Docker in the local disk on Sundays (the kind's own); the Storage Box itself on Sundays (the target's own).
    kinds.set(disk.id, 'docker', { schedule: SUNDAYS }, SUNDAY_0400_UTC);
    targets.setSchedule(box.id, SUNDAYS, SUNDAY_0400_UTC);
    const o = await read();
    expect(headOf(o.areas[1]!)).toEqual([
      ['Lokale Platte', SUNDAYS, true, SUNDAY_0400_UTC], ['Storage Box', SUNDAYS, true, SUNDAY_0400_UTC],
    ]);
    // The folders of the local disk keep its rhythm, the overall schedule (no stored due time: worked out).
    expect(headOf(o.areas[0]!)).toEqual([['Lokale Platte', DAILY, false, '2026-12-02T02:00:00.000Z']]);
    // Numbers of the kind alone are nothing of its rhythm; a schedule of the kind that cannot be read is own, unreadable.
    kinds.set(disk.id, 'docker', { schedule: null, retention: { daily: 3, weekly: 2, monthly: 1 } });
    kinds.set(box.id, 'docker', { schedule: DAILY }, MONDAY_0300_UTC);
    db.prepare("update target_kinds set schedule = 'kaputt' where target_id = ? and kind = 'docker'").run(box.id);
    expect(headOf((await read()).areas[1]!)).toEqual([
      ['Lokale Platte', DAILY, false, '2026-12-02T02:00:00.000Z'], ['Storage Box', null, true, null],
    ]);
  });

  it('nextBackupAt is the earliest takt with switched-on entries; nextBackupAreas names its kinds only when it lacks some', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    overview = withDocker(['nextcloud']);
    const nextcloud = switchedOn('nextcloud', disk);
    tick(folder('Dokumente'), disk, box);
    targets.setSchedule(disk.id, DAILY, MONDAY_0300_UTC);
    kinds.set(disk.id, 'docker', { schedule: SUNDAYS }, SUNDAY_0400_UTC);
    targets.setSchedule(box.id, DAILY, '2026-12-08T02:00:00.000Z');
    // The VMs of the box would be due first, but no VM is switched on there: that takt counts for nothing.
    kinds.set(box.id, 'vms', { schedule: DAILY }, '2026-12-01T15:00:00.000Z');
    expect((await read()).status).toMatchObject({ nextBackupAt: SUNDAY_0400_UTC, nextBackupTarget: 'Lokale Platte', nextBackupAreas: ['docker'] });
    // Docker after the takt of the target: that one comes first, and it lacks Docker.
    kinds.set(disk.id, 'docker', {}, '2026-12-13T03:00:00.000Z');
    expect((await read()).status).toMatchObject({ nextBackupAt: MONDAY_0300_UTC, nextBackupTarget: 'Lokale Platte', nextBackupAreas: ['folders'] });
    // Both at the same time are one run with every kind (E9-2): no brackets.
    kinds.set(disk.id, 'docker', {}, MONDAY_0300_UTC);
    expect((await read()).status).toMatchObject({ nextBackupAt: MONDAY_0300_UTC, nextBackupTarget: 'Lokale Platte', nextBackupAreas: null });
    // The container switched off: its takt has nothing switched on, the takt of the target has all kinds that have.
    kinds.set(disk.id, 'docker', {}, SUNDAY_0400_UTC);
    items.update(nextcloud.id, { enabled: false });
    expect((await read()).status).toMatchObject({ nextBackupAt: MONDAY_0300_UTC, nextBackupTarget: 'Lokale Platte', nextBackupAreas: null });
  });

  it('without anything of its own the overview is the same as before (nextBackupAreas null)', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    overview = withDocker(['nextcloud']);
    switchedOn('nextcloud', disk, box);
    tick(folder('Dokumente'), disk, box);
    targets.setSchedule(disk.id, DAILY, MONDAY_0300_UTC);
    targets.setSchedule(box.id, SUNDAYS, SUNDAY_0400_UTC);
    const o = await read();
    expect(o.status).toMatchObject({ nextBackupAt: SUNDAY_0400_UTC, nextBackupTarget: 'Storage Box', nextBackupAreas: null });
    // Both targets have a schedule of their own (the target's, not a kind's): own is true in both areas.
    for (const area of [o.areas[0]!, o.areas[1]!]) {
      expect(headOf(area)).toEqual([['Lokale Platte', DAILY, true, MONDAY_0300_UTC], ['Storage Box', SUNDAYS, true, SUNDAY_0400_UTC]]);
    }
    // Read without the rows at all (as before Etappe 9) it is the same overview, also with numbers of a kind alone.
    const before = await withDocker(['nextcloud'], { targetKinds: undefined }).getOverview(now);
    expect(o).toEqual(before);
    kinds.set(disk.id, 'docker', { retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(await read()).toEqual(before);
  });

  it('all three kinds with their own schedule: the target\'s own earlier due time is shown and counted nowhere', async () => {
    const disk = target('Lokale Platte');
    overview = withDocker(['nextcloud']);
    switchedOn('nextcloud', disk);
    tick(folder('Dokumente'), disk);
    // The scheduler keeps moving targets.next_due_at by the target's schedule (Monday), but no run belongs to it.
    targets.setDue(disk.id, { nextDueAt: MONDAY_0300_UTC });
    const TUESDAY_0300_UTC = '2026-12-08T02:00:00.000Z';
    const NEXT_SUNDAY_0400_UTC = '2026-12-13T03:00:00.000Z';
    const MONTHLY: Schedule = { kind: 'monthly', day: 1, time: '05:00' };
    kinds.set(disk.id, 'folders', { schedule: DAILY }, TUESDAY_0300_UTC);
    kinds.set(disk.id, 'docker', { schedule: SUNDAYS }, NEXT_SUNDAY_0400_UTC);
    kinds.set(disk.id, 'vms', { schedule: MONTHLY }, '2027-01-01T04:00:00.000Z');
    const o = await read();
    expect(o.status).toMatchObject({ nextBackupAt: TUESDAY_0300_UTC, nextBackupTarget: 'Lokale Platte', nextBackupAreas: ['folders'] });
    expect(headOf(o.areas[0]!)).toEqual([['Lokale Platte', DAILY, true, TUESDAY_0300_UTC]]);
    expect(headOf(o.areas[1]!)).toEqual([['Lokale Platte', SUNDAYS, true, NEXT_SUNDAY_0400_UTC]]);
    // The pairs („als Nächstes") take the takt of their kind.
    expect(o.areas[0]!.items[0]!.pairs[0]!.nextDueAt).toBe(TUESDAY_0300_UTC);
    expect(o.areas[1]!.items.find((i) => i.name === 'nextcloud')!.pairs[0]!.nextDueAt).toBe(NEXT_SUNDAY_0400_UTC);
    expect(JSON.stringify(o)).not.toContain(MONDAY_0300_UTC);
  });

  it('yieldNote names the next takt of another target', async () => {
    const disk = target('Lokale Platte');
    const box = target('Storage Box', 'storagebox');
    overview = withDocker(['nextcloud']);
    const nextcloud = switchedOn('nextcloud', disk);
    const photos = folder('Fotos');
    tick(photos, disk, box);
    targets.setSchedule(disk.id, DAILY, MONDAY_0300_UTC);
    kinds.set(disk.id, 'docker', { schedule: SUNDAYS }, SUNDAY_0400_UTC);
    targets.setSchedule(box.id, { kind: 'manual' }, null);
    pairs.ensure(photos.id, box.id);
    pairs.setUpload(photos.id, box.id, { doneBytes: 1, totalBytes: 2, rateBytesPerSecond: null, progressAt: '2026-12-01T11:00:00.000Z' });
    events.emit({
      type: 'run',
      run: { id: 'r', itemName: 'Fotos', itemIndex: 1, itemCount: 1, percent: 0.4, waiting: 0, targetName: 'Storage Box', firstUpload: true },
    });
    expect((await read()).status.yieldNote).toEqual({ at: SUNDAY_0400_UTC, targetName: 'Lokale Platte' });
    // Nothing of Docker switched on: the takt of the target is the next.
    items.update(nextcloud.id, { enabled: false });
    expect((await read()).status.yieldNote).toEqual({ at: MONDAY_0300_UTC, targetName: 'Lokale Platte' });
  });
});

describe('the targets, the days and the amount of the overview (Etappe 11, T7.4)', () => {
  // The days are counted in the server's zone: the same zone everywhere the tests run.
  let savedZone: string | undefined;
  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
  });
  afterEach(() => {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  /** One finished backup run, queued and begun at `at`. */
  function backupRun(runs: RunStore, clock: { at: Date }, at: string, result: RunResult, kind: 'backup' | 'check' = 'backup'): void {
    clock.at = new Date(at);
    const id = runs.add('schedule', { kind: 'all' }, kind);
    runs.begin(id, { itemCount: 0, areas: [] });
    runs.finish(id, result, { newBytes: 0, itemCount: 0, areas: [] });
  }

  it('getOverview gives exactly 28 days, history of the last 30 days, and every target in the order of the runs with its stored used, free and total bytes', async () => {
    const box = target('Storage Box', 'storagebox');
    const disk = target('Lokale Platte');
    targets.setUsedBytes(disk.id, 5_000);
    targets.setSpace(disk.id, { freeBytes: 900_000, totalBytes: 1_000_000 }, '2026-12-01T03:00:00.000Z');
    const clock = { at: now };
    const runs = new RunStore(db, () => clock.at);
    // 3.11. 00:30 in Berlin: inside the day of slack, but before the first of the 28 days.
    backupRun(runs, clock, '2026-11-02T23:30:00.000Z', 'error');
    backupRun(runs, clock, '2026-11-04T02:00:00.000Z', 'ok');
    backupRun(runs, clock, '2026-11-30T02:00:00.000Z', 'warning');
    backupRun(runs, clock, '2026-11-30T08:00:00.000Z', 'ok');
    backupRun(runs, clock, '2026-12-01T02:00:00.000Z', 'interrupted');
    backupRun(runs, clock, '2026-12-01T09:00:00.000Z', 'ok');
    // A check is no backup.
    backupRun(runs, clock, '2026-11-20T02:00:00.000Z', 'error', 'check');
    const days = new ProtectedDayStore(db);
    for (const [day, bytes] of [['2026-10-31', 1], ['2026-11-02', 2], ['2026-11-15', 3], ['2026-12-01', 4], ['2026-12-02', 5]] as const) {
      days.record(day, bytes, `${day}T02:10:00.000Z`);
    }
    // Something that would check a target live: the overview never calls it.
    const targetService = { check: vi.fn(), access: vi.fn() };
    const withAll = { ...deps(), runResults: runs, protectedDays: days, targetService };
    overview = createRealOverview(withAll);
    const o = await read();
    expect(o.days).toHaveLength(28);
    expect(o.days[0]).toEqual({ day: '2026-11-04', result: 'ok' });
    expect(o.days.at(-1)).toEqual({ day: '2026-12-01', result: 'ok' });
    expect(o.days.at(-2)).toEqual({ day: '2026-11-30', result: 'warning' });
    expect(o.days.filter((day) => day.result !== null)).toHaveLength(3);
    expect(o.history).toEqual([{ day: '2026-11-02', bytes: 2 }, { day: '2026-11-15', bytes: 3 }, { day: '2026-12-01', bytes: 4 }]);
    expect(o.targets).toEqual([
      { id: disk.id, name: 'Lokale Platte', kind: 'local', usedBytes: 5_000, freeBytes: 900_000, totalBytes: 1_000_000 },
      { id: box.id, name: 'Storage Box', kind: 'storagebox', usedBytes: null, freeBytes: null, totalBytes: null },
    ]);
    expect(targetService.check).not.toHaveBeenCalled();
    expect(targetService.access).not.toHaveBeenCalled();
  });

  it('without runs and with an empty protected_days the overview has 28 days of null and history []', async () => {
    overview = createRealOverview({ ...deps(), runResults: new RunStore(db), protectedDays: new ProtectedDayStore(db) });
    const o = await read();
    expect(o.days).toEqual(lastDays(now, 28).map((day) => ({ day, result: null })));
    expect(o.days.at(-1)!.day).toBe('2026-12-01');
    expect(o.history).toEqual([]);
    expect(o.targets).toEqual([]);
  });

  it('without runResults and protectedDays (P13) days are 28 times null and history is []', async () => {
    const runs = new RunStore(db, () => now);
    const id = runs.add('schedule', { kind: 'all' });
    runs.begin(id, { itemCount: 0, areas: [] });
    runs.finish(id, 'error', { newBytes: 0, itemCount: 0, areas: [] });
    new ProtectedDayStore(db).record('2026-12-01', 7, now.toISOString());
    const o = await read();
    expect(o.days).toEqual(lastDays(now, 28).map((day) => ({ day, result: null })));
    expect(o.history).toEqual([]);
  });
});
