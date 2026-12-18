import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunTrigger } from '../api-types.ts';
import type { BackupOutcome, ResticClient, SnapshotInfo } from '../restic/client.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// Etappe 9 (Design 4 „USB-Platte", E9-6, R5): a run by schedule notes the kinds it held when it missed the USB-Platte;
// a run that reaches the disk takes only its own kinds out. Runs as the USB tests of runner.test.ts: restic and the
// target service are stand-ins, the stores are real.

const START = '2026-12-01T10:00:00.000Z';
const EARLIER = '2026-11-27T02:00:00.000Z';

describe('runBackup and the kinds a USB-Platte missed', () => {
  let tmp: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let disk: Target;
  let fotos: Item;
  let check: Mock<TargetService['check']>;
  let backup: Mock<ResticClient['backup']>;
  const now = (): Date => new Date(START);
  const reachable = { reachable: true, freeBytes: 1000, totalBytes: 2000 };
  const usbMissing = { reachable: false, freeBytes: null, totalBytes: null, problem: 'usb_missing' as const };
  const outcome: BackupOutcome = {
    snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3, unreadable: [], complete: true,
  };

  function run(scope: RunScope, trigger: RunTrigger): Promise<unknown> {
    const deps: RunnerDeps = {
      items, targets, pairs, runs,
      targetService: { access: (where) => ({ location: where.location, passwordFile: path.join(tmp, 'pw') }), check },
      restic: {
        backup, unlock: async () => {}, usedBytes: async () => 5000, forget: async () => ({ removed: 0, kept: 1 }),
        prune: async () => ({ freedBytes: 0 }), snapshots: async (): Promise<SnapshotInfo[]> => [],
      },
      serverName: 'testserver', configDir: path.join(tmp, 'config'), sharesRoot: path.join(tmp, 'shares'), events: new RunEvents(), now,
    };
    const runId = runs.add(trigger, scope);
    return runBackup(deps, runId, { scope, trigger }, new AbortController().signal, new AbortController().signal);
  }

  /** A switched-on VM ticking the disk; without libvirt in the deps the run never touches it. */
  function vm(): void {
    db.prepare(
      `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
       values ('vm-1', 'vms', 'aaaaaaaa-0000-4000-8000-0000000000aa', 'Windows', 1, '[]', ?, ?)`,
    ).run(START, JSON.stringify([disk.id]));
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-missed-'));
    fs.mkdirSync(path.join(tmp, 'shares', 'Fotos'), { recursive: true });
    db = openDatabase(path.join(tmp, 'config'));
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    disk = targets.add({ name: 'USB-Platte', kind: 'usb', location: path.join(tmp, 'usb-platte'), repoId: 'u'.repeat(64) });
    // Cleaned up just now: no clean-up is due.
    targets.setLastPrunedAt(disk.id, START);
    fotos = items.addFolder(path.join(tmp, 'shares', 'Fotos'), [], [disk.id]);
    check = vi.fn<TargetService['check']>(async () => reachable);
    backup = vi.fn<ResticClient['backup']>(async () => outcome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a scheduled run with areas vms that misses the USB disk stores missed_areas vms', async () => {
    vm();
    check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
    await run({ kind: 'target', targetId: disk.id, areas: ['vms'] }, 'schedule');
    expect(targets.get(disk.id)!.missedAt).toBe(START);
    expect(targets.missedAreas(disk.id)).toEqual(['vms']);
    // The run of the whole target the next night adds the other kinds: all three, stored as null; the first time stays.
    await run({ kind: 'target', targetId: disk.id }, 'schedule');
    expect(targets.get(disk.id)!.missedAt).toBe(START);
    expect(targets.missedAreas(disk.id)).toBeNull();
    expect(db.prepare('select missed_areas from targets where id = ?').get(disk.id)).toEqual({ missed_areas: null });
  });

  it('a scheduled run of the whole target that misses the disk stores no list: all three, as before the update', async () => {
    check.mockImplementation(async () => usbMissing);
    await run({ kind: 'target', targetId: disk.id }, 'schedule');
    expect(db.prepare('select missed_at, missed_areas from targets where id = ?').get(disk.id))
      .toEqual({ missed_at: START, missed_areas: null });
  });

  it('a run that reaches the disk takes only its areas out of missed_areas (R5)', async () => {
    targets.setMissedAt(disk.id, EARLIER, ['folders', 'vms']);
    await run({ kind: 'target', targetId: disk.id, areas: ['folders'] }, 'schedule');
    expect(backup).toHaveBeenCalledTimes(1);
    // The VMs stay missed: yellow at the target, caught up when the disk is seen again.
    expect(targets.missedAreas(disk.id)).toEqual(['vms']);
    expect(targets.get(disk.id)!.missedAt).toBe(EARLIER);
    // A run by hand of the whole target takes the rest out.
    await run({ kind: 'target', targetId: disk.id }, 'manual');
    expect(targets.get(disk.id)!.missedAt).toBeNull();
    expect(targets.missedAreas(disk.id)).toBeNull();
    expect(fotos.enabled).toBe(true);
  });

  it('a run of one area that reaches the disk takes that kind out; a run of one folder counts as all three', async () => {
    targets.setMissedAt(disk.id, EARLIER, ['folders', 'docker']);
    await run({ kind: 'area', area: 'folders' }, 'manual');
    expect(targets.missedAreas(disk.id)).toEqual(['docker']);
    expect(targets.get(disk.id)!.missedAt).toBe(EARLIER);
    await run({ kind: 'item', itemId: fotos.id }, 'manual');
    expect(targets.get(disk.id)!.missedAt).toBeNull();
  });
});
