import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunEvents } from '../runs/events.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { type Item, ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { type Target, TargetStore } from '../store/targets.ts';
import { collectFacts, type FolderReader, itemParts, type StatusDeps } from './facts.ts';

// Local time through the local constructor: Monday 14.12.2026 12:00 in every zone.
const NOW = new Date(2026, 11, 14, 12, 0);

let dir: string;
let db: DatabaseSync;
let shares: string;
let items: ItemStore;
let targets: TargetStore;
let pairs: PairStore;
let settings: SettingsStore;
/** The time of the tick each item is read with (the store writes the clock of the machine). */
let tickedAt: Record<string, Record<string, string>>;

const deps = (over: Partial<StatusDeps> = {}): StatusDeps => ({
  items: {
    list: (kind) => items.list(kind).map((item) => ({ ...item, tickedAt: tickedAt[item.id] ?? item.tickedAt })),
    sourceState: (id) => items.sourceState(id),
  },
  areas: new LegacyAreaStore(db), targets, pairs, settings, events: new RunEvents(), sharesRoot: shares,
  // Etappe 9: the rows of target_kinds, as main.ts gives them; without a row every kind follows its target.
  targetKinds: new TargetKindStore(db), ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-facts-'));
  db = openDatabase(path.join(dir, 'config'));
  shares = path.join(dir, 'mnt', 'user');
  fs.mkdirSync(shares, { recursive: true });
  items = new ItemStore(db);
  targets = new TargetStore(db);
  pairs = new PairStore(db);
  settings = new SettingsStore(db);
  settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
  tickedAt = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function target(name: string): Target {
  return targets.add({ name, kind: 'local', location: path.join(dir, 'mnt', 'disk1', name), repoId: name.padEnd(64, '0') });
}

function folder(name: string, ticked: Target[] = [], made = true): Item {
  const ref = path.join(shares, name);
  fs.mkdirSync(ref, { recursive: true });
  const item = items.update(items.addFolder(ref, [], []).id, { targetIds: ticked.map((t) => t.id) });
  if (!made) fs.rmSync(ref, { recursive: true });
  return item;
}

describe('collectFacts', () => {
  it('gives every folder as an entry with its disk, switched on or not, and every target in the order of the runs', async () => {
    const disk = target('Platte');
    const docs = folder('Dokumente', [disk]);
    const gone = folder('Weg', [disk], false);
    const off = items.update(folder('Aus', [disk]).id, { enabled: false });
    const facts = await collectFacts(deps(), NOW);
    expect(facts.entries.map((e) => [e.item.name, e.enabled, e.folder?.kind])).toEqual([
      ['Dokumente', true, 'present'], ['Weg', true, 'missing'], ['Aus', false, 'present'],
    ]);
    expect(facts.entries.map((e) => e.item.id)).toEqual([docs.id, gone.id, off.id]);
    expect(facts.entries.every((e) => e.container === null && e.vm === null && e.copies.size === 0)).toBe(true);
    expect(facts.targets.map((t) => t.id)).toEqual([disk.id]);
    // Without Docker, libvirt, runs and notifications: nothing of them.
    expect(facts).toMatchObject({ dockerAccess: null, vmAccess: null, newestBackup: null, channels: null, seen: null });
  });

  it('the overview shows a container and a VM without a row with the preselected targets as defaultTargetIds', async () => {
    const a = target('Platte');
    const b = target('Zweite');
    new LegacyAreaStore(db).setDefaultTargets('docker', [b.id]);
    new LegacyAreaStore(db).setDefaultTargets('vms', [b.id]);
    const insert = db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values (?, ?, ?, ?, 1, '[]', ?, ?)");
    insert.run('c1', 'docker', 'plex', 'plex', '2026-12-11T10:00:00.000Z', JSON.stringify([a.id, b.id]));
    insert.run('c2', 'docker', 'mariadb', 'mariadb', '2026-12-11T10:00:00.000Z', JSON.stringify([a.id]));
    insert.run('v1', 'vms', '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab', 'Windows', '2026-12-11T10:00:00.000Z', JSON.stringify([a.id, b.id]));
    const facts = await collectFacts(deps(), NOW);
    // what every switched-on entry of the kind ticks; folders keep the stored list
    expect(facts.defaults).toEqual({ folders: [], docker: [a.id], vms: [a.id, b.id] });
  });

  it('counts the days of never from the first due time after the tick', async () => {
    const disk = target('Platte');
    const docs = folder('Dokumente', [disk]);
    // Ticked on Thursday 10.12. at 08:00: due on Friday at 03:00; never since then, 3 days of the calendar to Monday.
    tickedAt[docs.id] = { [disk.id]: new Date(2026, 11, 10, 8, 0).toISOString() };
    const facts = await collectFacts(deps(), NOW);
    expect(facts.entries[0]!.parts.pairs[0]!.state).toBe('never');
    expect([...facts.entries[0]!.parts.neverDays]).toEqual([[disk.id, 3]]);
    // Ticked this morning: it waits, no days.
    tickedAt[docs.id] = { [disk.id]: new Date(2026, 11, 14, 8, 0).toISOString() };
    const later = await collectFacts(deps(), NOW);
    expect(later.entries[0]!.parts.pairs[0]!.state).toBe('waiting');
    expect(later.entries[0]!.parts.neverDays.size).toBe(0);
  });

  it('reads the newest backup, the channels and the seen keys, and stands without them when they throw', async () => {
    folder('Dokumente');
    const run = { id: 'r1', finishedAt: NOW.toISOString(), steps: [] };
    const channel = { kind: 'email' as const, choices: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false }, failingSince: null };
    const newestFinished = vi.fn(() => run);
    const given = deps({
      runs: { newestFinished } as unknown as StatusDeps['runs'],
      notify: { channels: () => [channel], seenKeys: () => new Set(['almost_full|-|x|-']) } as unknown as StatusDeps['notify'],
    });
    expect(await collectFacts(given, NOW)).toMatchObject({ newestBackup: run, channels: [channel], seen: new Set(['almost_full|-|x|-']) });
    expect(newestFinished).toHaveBeenCalledWith('backup');
    const failing = deps({
      runs: { newestFinished: () => { throw new Error('locked'); } } as unknown as StatusDeps['runs'],
      notify: { channels: () => { throw new Error('locked'); }, seenKeys: () => new Set() } as unknown as StatusDeps['notify'],
    });
    const facts = await collectFacts(failing, NOW);
    expect(facts).toMatchObject({ newestBackup: null, channels: null, seen: null });
    expect(facts.entries).toHaveLength(1);
  });

  it('facts carry check row, take-over, other writer and the two counters of each target', async () => {
    const disk = target('Platte');
    const other = target('Zweite');
    folder('Dokumente', [disk, other]);
    targets.takenOver(disk.id, '2026-12-12T02:00:00.000Z', 'andere-installation');
    targets.otherWriter(disk.id, '2026-12-13T02:00:00.000Z');
    for (let i = 0; i < 3; i++) targets.pruneFailed(disk.id, `2026-12-1${i}T03:00:00.000Z`);
    for (let i = 0; i < 4; i++) targets.appSettingsFailed(disk.id, `2026-12-1${i}T04:00:00.000Z`);
    targets.checkDamaged(disk.id, '2026-12-13T05:00:00.000Z', { errors: 2, brokenPacks: 1, repairIndex: false });
    const facts = await collectFacts(deps(), NOW);
    const read = facts.targets.find((t) => t.id === disk.id)!;
    expect(read).toMatchObject({
      takenOverAt: '2026-12-12T02:00:00.000Z', takenOverBy: 'andere-installation', otherWriterAt: '2026-12-13T02:00:00.000Z',
      otherWriterAck: null, pruneFailures: 3, pruneFailedSince: '2026-12-10T03:00:00.000Z', appSettingsFailures: 4,
      appSettingsFailedSince: '2026-12-10T04:00:00.000Z',
    });
    // Every target has its row of target_checks, as the store keeps it.
    expect(facts.checks).toEqual(new Map([[disk.id, targets.check(disk.id)], [other.id, targets.check(other.id)]]));
    expect(facts.checks?.get(disk.id)).toMatchObject({ result: 'damaged', resultAt: '2026-12-13T05:00:00.000Z' });
    expect(facts.checks?.get(other.id)).toMatchObject({ result: null, lastCompleteAt: null, createdAt: other.createdAt });
    // Without `check` (an older stand-in of the stores) and when reading fails: no rows, the rest stands.
    const without = await collectFacts(deps({ targets: { get: (id) => targets.get(id), list: () => targets.list() } }), NOW);
    expect(without.checks).toBeNull();
    expect(without.targets).toHaveLength(2);
    const failing = deps({
      targets: { get: (id) => targets.get(id), list: () => targets.list(), check: () => { throw new Error('locked'); } },
    });
    const facts2 = await collectFacts(failing, NOW);
    expect(facts2.checks).toBeNull();
    expect(facts2.entries).toHaveLength(1);
  });

  it('reads the folders through the reader it is given, once for each state', async () => {
    folder('Dokumente');
    const readFolders = vi.fn<FolderReader>(async (list) => list.map(() => ({ kind: 'unknown' as const })));
    const given = deps({ readFolders });
    expect((await collectFacts(given, NOW)).entries[0]!.folder).toEqual({ kind: 'unknown' });
    await collectFacts(given, NOW);
    expect(readFolders).toHaveBeenCalledTimes(2);
  });
});

describe('the rhythm of the kind of an entry in a target (Etappe 9, Design 5)', () => {
  /** A container with a row, switched on, ticking `at`; without Docker in the deps it is read by itemParts alone. */
  function container(id: string, name: string, at: Target): Item {
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values (?, 'docker', ?, ?, 1, '[]', ?, ?)")
      .run(id, name, name, NOW.toISOString(), JSON.stringify([at.id]));
    return items.get(id)!;
  }

  function backedUp(item: Item, at: Target, time: Date): void {
    pairs.ensure(item.id, at.id);
    pairs.update(item.id, at.id, { lastResult: 'ok', lastSuccessAt: time.toISOString(), lastSnapshotId: 's1', firstComplete: true });
  }

  it("a container's pair counts overdue and never by the docker rhythm in that target, and shows the docker takt as next", () => {
    const disk = target('Lokale Platte');
    // The target follows the overall schedule, daily 03:00 (beforeEach); its next due time is Tuesday 03:00.
    const tuesday = new Date(2026, 11, 15, 3, 0);
    const wednesday = new Date(2026, 11, 16, 4, 0);
    targets.setDue(disk.id, { nextDueAt: tuesday.toISOString() });
    // Docker in this target: only on Wednesdays at 04:00, next on Wednesday.
    new TargetKindStore(db).set(disk.id, 'docker', { schedule: { kind: 'weekdays', weekdays: [3], time: '04:00' } }, wednesday.toISOString());
    const nextcloud = container('c1', 'nextcloud', disk);
    const docs = folder('Dokumente', [disk]);
    // Both last backed up on Thursday 10.12. at 04:00, 4 days and 8 hours before NOW.
    backedUp(nextcloud, disk, new Date(2026, 11, 10, 4, 0));
    backedUp(docs, disk, new Date(2026, 11, 10, 4, 0));

    // Weekly on Wednesdays allows 7 days and 12 hours: the container is fine; the folder follows the target, daily: overdue.
    expect(itemParts(deps(), nextcloud, NOW).pairs[0]).toMatchObject({ state: 'ok', nextDueAt: wednesday.toISOString() });
    expect(itemParts(deps(), docs, NOW).pairs[0]).toMatchObject({ state: 'overdue', overdueDays: 4, nextDueAt: tuesday.toISOString() });

    // Never tried, ticked on Saturday 12.12. at 08:00: by the daily rhythm due on Sunday 03:00, past by more than 12 hours
    // („noch nie" since 1 day); by Wednesdays not before 16.12.: it waits.
    const ticked = { [disk.id]: new Date(2026, 11, 12, 8, 0).toISOString() };
    const mariadb = { ...container('c2', 'mariadb', disk), tickedAt: ticked };
    const fotos = { ...folder('Fotos', [disk]), tickedAt: ticked };
    const waiting = itemParts(deps(), mariadb, NOW);
    expect(waiting.pairs[0]).toMatchObject({ state: 'waiting', nextDueAt: wednesday.toISOString() });
    expect(waiting.neverDays.size).toBe(0);
    const never = itemParts(deps(), fotos, NOW);
    expect(never.pairs[0]!.state).toBe('never');
    expect([...never.neverDays]).toEqual([[disk.id, 1]]);

    // Without the store of the kinds (a stand-in of a test) every kind follows its target, as before Etappe 9.
    const { targetKinds: _, ...without } = deps();
    expect(itemParts(without, nextcloud, NOW).pairs[0]).toMatchObject({ state: 'overdue', nextDueAt: tuesday.toISOString() });
    expect(itemParts(without, mariadb, NOW).pairs[0]!.state).toBe('never');
  });

  it('only numbers of the kind change nothing of its rhythm; a damaged schedule of the kind is never overdue and never „noch nie"', () => {
    const disk = target('Lokale Platte');
    const kinds = new TargetKindStore(db);
    const nextcloud = container('c1', 'nextcloud', disk);
    backedUp(nextcloud, disk, new Date(2026, 11, 10, 4, 0));
    kinds.set(disk.id, 'docker', { retention: { daily: 3, weekly: 2, monthly: 1 } });
    expect(itemParts(deps(), nextcloud, NOW).pairs[0]!.state).toBe('overdue');
    db.prepare("update target_kinds set schedule = 'kaputt' where target_id = ? and kind = 'docker'").run(disk.id);
    expect(itemParts(deps(), nextcloud, NOW).pairs[0]).toMatchObject({ state: 'ok', nextDueAt: null });
    const fresh = { ...container('c2', 'mariadb', disk), tickedAt: { [disk.id]: new Date(2026, 11, 1, 8, 0).toISOString() } };
    expect(itemParts(deps(), fresh, NOW).pairs[0]!.state).toBe('waiting');
  });
});
