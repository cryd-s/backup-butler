import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunScope, RunTrigger, Schedule } from '../api-types.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { CATCH_UP_SETTING, Scheduler } from './scheduler.ts';
import { usbPresence, type Presence } from './usb-return.ts';

// The catch-up of a USB-Platte (the design, section 2 „Nachholen", H5): one run per return of the disk, seen by three
// file accesses only, never waited for in the tick, whatever „Verpasste Backups nachholen" says.

const TMPFS = 0x01021994;
const EXT4 = 0xef53;
const BACK = 'Eine USB-Platte ist wieder eingehängt; die App holt ihr Backup nach.';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-usb-return-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Lets every look that has its answer finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('usbPresence', () => {
  let place: string;

  beforeEach(() => {
    place = path.join(dir, 'disks', 'usb', 'backup');
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, 'config'), 'x');
  });

  it('sees the disk there: the folder, on a disk, with the file config', async () => {
    expect(await usbPresence(place, async () => EXT4)).toBe('there');
    // Without a way to ask the file system it is not asked, as in TargetService.
    expect(await usbPresence(place)).toBe('there');
  });

  it('sees it missing when the folder is gone, lies in memory, or holds no config, and writes nothing', async () => {
    expect(await usbPresence(place, async () => TMPFS)).toBe('missing');
    fs.rmSync(path.join(place, 'config'));
    expect(await usbPresence(place, async () => EXT4)).toBe('missing');
    fs.rmSync(path.join(dir, 'disks', 'usb'), { recursive: true });
    expect(await usbPresence(place, async () => EXT4)).toBe('missing');
    expect(fs.readdirSync(path.join(dir, 'disks'))).toEqual([]);
  });

  it('knows nothing when an access does not answer in time, and says so only once that access returned', async () => {
    let answered = false;
    const hanging = new Promise<number>((resolve) => {
      setTimeout(() => {
        answered = true;
        resolve(EXT4);
      }, 100);
    });
    expect(await usbPresence(place, () => hanging, 20)).toBe('unknown');
    // Its thread was busy until then: the look did not end before it.
    expect(answered).toBe(true);
  });
});

describe('the scheduler and a USB-Platte that is missed', () => {
  const MANUAL: Schedule = { kind: 'manual' };
  let db: DatabaseSync;
  let targets: TargetStore;
  let items: ItemStore;
  let settings: SettingsStore;
  let disk: Target;
  let queue: {
    enqueue: ReturnType<typeof vi.fn<(trigger: RunTrigger, scope: RunScope) => string>>;
    has: ReturnType<typeof vi.fn<(scope: RunScope) => boolean>>;
  };
  let logs: string[];
  let presence: ReturnType<typeof vi.fn<(location: string) => Promise<Presence>>>;
  let scheduler: Scheduler;
  let now: Date;

  function make(): Scheduler {
    return new Scheduler({
      targets, items, areas: new LegacyAreaStore(db), pairs: { resumable: () => [] }, runs: new RunStore(db, () => now), queue,
      settings, now: () => now, setTicker: () => () => {}, usbPresence: presence, log: (line) => logs.push(line),
    });
  }

  beforeEach(() => {
    now = new Date('2026-12-03T12:00:00.000Z');
    db = openDatabase(path.join(dir, 'config'));
    targets = new TargetStore(db);
    items = new ItemStore(db);
    settings = new SettingsStore(db);
    // By hand only: no due time queues anything here, only the catch-up.
    settings.set('default_schedule', JSON.stringify(MANUAL));
    disk = targets.add({ name: 'USB-Platte', kind: 'usb', location: path.join(dir, 'disks', 'usb', 'backup'), repoId: 'u'.repeat(64) });
    targets.setMissedAt(disk.id, '2026-12-01T02:00:00.000Z');
    const folder = items.addFolder(path.join(dir, 'Dokumente'), []);
    items.update(folder.id, { targetIds: [disk.id] });
    queue = { enqueue: vi.fn((_trigger: RunTrigger, _scope: RunScope) => 'lauf'), has: vi.fn((_scope: RunScope) => false) };
    logs = [];
    presence = vi.fn(async () => 'there' as Presence);
    scheduler = make();
  });

  afterEach(() => {
    scheduler.stop();
    db.close();
  });

  const scope = () => ({ kind: 'target', targetId: disk.id });

  it('queues one run by schedule once the disk is back, and says so in the log', async () => {
    scheduler.start();
    await settle();
    expect(presence).toHaveBeenCalledWith(disk.location);
    expect(queue.enqueue.mock.calls).toEqual([['schedule', scope()]]);
    expect(logs).toEqual([BACK]);
    for (let i = 0; i < 5; i++) {
      scheduler.tick();
      await settle();
    }
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('queues one run per return, not one per tick, while another disk under the same name stays plugged in', async () => {
    scheduler.start();
    await settle();
    // Its run found the other disk: missedAt stays. The disk stays there for many ticks.
    for (let i = 0; i < 10; i++) {
      scheduler.tick();
      await settle();
    }
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    presence.mockResolvedValue('missing');
    scheduler.tick();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    presence.mockResolvedValue('there');
    scheduler.tick();
    await settle();
    scheduler.tick();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
  });

  it('counts a look that knows nothing neither as there nor as missing', async () => {
    presence.mockResolvedValue('unknown');
    scheduler.start();
    await settle();
    expect(queue.enqueue).not.toHaveBeenCalled();
    presence.mockResolvedValue('there');
    scheduler.tick();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    presence.mockResolvedValue('unknown');
    scheduler.tick();
    await settle();
    presence.mockResolvedValue('there');
    scheduler.tick();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('catches up whatever \u201eVerpasste Backups nachholen" says', async () => {
    settings.set(CATCH_UP_SETTING, '0');
    scheduler.start();
    await settle();
    expect(queue.enqueue.mock.calls).toEqual([['schedule', scope()]]);
  });

  it('looks only at a USB-Platte that a run by schedule found missing', async () => {
    targets.setMissedAt(disk.id, null);
    targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'lokal'), repoId: 'l'.repeat(64) });
    scheduler.start();
    await settle();
    expect(presence).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('never waits for a look in the tick, and begins no second one while one hangs', async () => {
    presence.mockReturnValue(new Promise<Presence>(() => {}));
    scheduler.start();
    for (let i = 0; i < 5; i++) {
      scheduler.tick();
      await settle();
    }
    expect(presence).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('takes at most one thread per hanging disk: no new look until the file call of the last one returns', async () => {
    // The disk is plugged in, but its mount hangs at the question of its file system; a second disk is simply gone.
    fs.mkdirSync(disk.location, { recursive: true });
    fs.writeFileSync(path.join(disk.location, 'config'), 'x');
    const other = targets.add({ name: 'Zweite Platte', kind: 'usb', location: path.join(dir, 'disks', 'zwei', 'backup'), repoId: 'v'.repeat(64) });
    targets.setMissedAt(other.id, '2026-12-01T02:00:00.000Z');
    // Every file call at the disk hangs until the mount answers again.
    const hanging: ((type: number) => void)[] = [];
    let answers = false;
    const asked: string[] = [];
    const fileSystemType = (location: string): Promise<number> => {
      asked.push(location);
      if (location !== disk.location || answers) return Promise.resolve(EXT4);
      return new Promise<number>((resolve) => {
        hanging.push(resolve);
      });
    };
    // Each look gives up after 20 ms; the file call it began goes on hanging.
    let otherLooked = 0;
    presence = vi.fn(async (location: string) => {
      const found = await usbPresence(location, fileSystemType, 20);
      if (location === other.location) otherLooked++;
      return found;
    });
    scheduler = make();
    /** The looks at the disk once one hangs there. */
    let before = 0;
    try {
      scheduler.start();
      // Until a look hangs at the file call of the disk. Under load the first step of a look (a real stat, 20 ms) can
      // run out first: that look ends unknown, and only a later tick reaches the hanging call (review R3 I2).
      await vi.waitFor(() => {
        if (hanging.length === 0) scheduler.tick();
        expect(hanging).toHaveLength(1);
      });
      const lookedAt = (location: string) => presence.mock.calls.filter(([l]) => l === location).length;
      // Every look at the other disk begun so far has ended.
      await vi.waitFor(() => expect(otherLooked).toBe(lookedAt(other.location)));
      before = lookedAt(disk.location);
      const otherBefore = otherLooked;
      for (let i = 0; i < 10; i++) {
        // tick() returns while the file call at the disk hangs: it never waits.
        scheduler.tick();
        // Longer than the limit of a look, and until the look at the other disk is done.
        await new Promise((resolve) => setTimeout(resolve, 30));
        await vi.waitFor(() => expect(otherLooked).toBe(otherBefore + i + 1));
      }
      // One file call hangs for the disk, not one per tick: no new look began; the other disk was looked at at every tick.
      expect(hanging).toHaveLength(1);
      expect(lookedAt(disk.location)).toBe(before);
      expect(lookedAt(other.location)).toBe(otherBefore + 10);
      expect(queue.enqueue).not.toHaveBeenCalled();
    } finally {
      answers = true;
      for (const answer of hanging) answer(EXT4);
    }
    // The hanging call returned at last: looks begin again, and this one sees the disk there.
    await settle();
    scheduler.tick();
    await vi.waitFor(() => expect(queue.enqueue.mock.calls).toEqual([['schedule', scope()]]));
    expect(presence.mock.calls.filter(([l]) => l === disk.location)).toHaveLength(before + 1);
    expect(asked.filter((l) => l === disk.location)).toHaveLength(2);
  });

  it('lets a due target run while the look at the disk hangs', async () => {
    presence.mockReturnValue(new Promise<Presence>(() => {}));
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'lokal'), repoId: 'l'.repeat(64) });
    targets.setSchedule(local.id, { kind: 'daily', time: '03:00' }, '2026-12-03T12:00:30.000Z');
    const folder = items.addFolder(path.join(dir, 'Fotos'), []);
    items.update(folder.id, { targetIds: [local.id] });
    scheduler.start();
    now = new Date('2026-12-03T12:01:00.000Z');
    scheduler.tick();
    expect(queue.enqueue.mock.calls).toEqual([['schedule', { kind: 'target', targetId: local.id }]]);
    expect(presence).toHaveBeenCalledTimes(1);
  });

  it('queues nothing while no switched-on folder ticks the disk, or a run of it waits already', async () => {
    queue.has.mockReturnValue(true);
    scheduler.start();
    await settle();
    expect(queue.enqueue).not.toHaveBeenCalled();
    const folder = items.list('folders')[0]!;
    items.update(folder.id, { targetIds: [] });
    queue.has.mockReturnValue(false);
    presence.mockResolvedValue('missing');
    scheduler.tick();
    await settle();
    presence.mockResolvedValue('there');
    scheduler.tick();
    await settle();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('queues nothing for a disk whose run reached it meanwhile', async () => {
    let answer!: (presence: Presence) => void;
    presence.mockReturnValue(new Promise<Presence>((resolve) => {
      answer = resolve;
    }));
    scheduler.start();
    targets.setMissedAt(disk.id, null);
    answer('there');
    await settle();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('queues nothing once stopped, and counts the disk as not there after a new start', async () => {
    let answer!: (presence: Presence) => void;
    presence.mockReturnValue(new Promise<Presence>((resolve) => {
      answer = resolve;
    }));
    scheduler.start();
    scheduler.stop();
    answer('there');
    await settle();
    expect(queue.enqueue).not.toHaveBeenCalled();
    presence.mockResolvedValue('there');
    scheduler.start();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.start();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
  });

  it('says a failing queue once and tries again at the next look', async () => {
    queue.enqueue.mockImplementation(() => {
      throw new Error('voll');
    });
    scheduler.start();
    await settle();
    scheduler.tick();
    await settle();
    expect(logs).toEqual(['Nachholen einer USB-Platte nicht eingereiht: Error']);
    queue.enqueue.mockImplementation(() => 'lauf');
    scheduler.tick();
    await settle();
    expect(queue.enqueue).toHaveBeenCalledTimes(3);
    expect(logs.at(-1)).toBe(BACK);
  });

  it('looks with the real file accesses when no way is given, and writes nothing at the place', async () => {
    const real = new Scheduler({
      targets, items, areas: new LegacyAreaStore(db), pairs: { resumable: () => [] }, runs: new RunStore(db, () => now), queue,
      settings, now: () => now, setTicker: () => () => {},
    });
    try {
      real.start();
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'disks'))).toBe(false));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(queue.enqueue).not.toHaveBeenCalled();
      fs.mkdirSync(disk.location, { recursive: true });
      fs.writeFileSync(path.join(disk.location, 'config'), 'x');
      real.tick();
      await vi.waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1));
    } finally {
      real.stop();
    }
  });
});
