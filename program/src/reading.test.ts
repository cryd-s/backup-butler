import { describe, expect, it } from 'vitest';
import type { SnapshotInfo } from '../../server/src/restic/client.ts';
import { LIMITS } from '../../server/src/limits.ts';
import { PROGRAM_CHECK_FRESH_MS } from './caps.ts';
import type { OpenedTarget } from './open-target.ts';
import { OtherTargetError, ProgramEntries, programFolders, programReachable, type ProgramStates } from './reading.ts';

// What the program lists of the opened target (Etappe 8, Design 5.2): the folders, the containers, the VMs, each of
// every computer; never the settings of the app (kind-app). The kind of each entry is remembered from the list, and its
// states are read with that kind.

const TARGET = { id: 't1', name: 'Lokale Platte', kind: 'local' as const };
const LISTED_IN = [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }];
const UUID = '5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';

let counter = 0;
function state(paths: string[], tags: string[], time = '2026-11-30T03:00:00.000Z', host = 'rechner-a'): SnapshotInfo {
  counter++;
  return { id: String(counter).padStart(64, '0'), time, tags, paths, host, summary: null };
}

const FOTOS = state(['/mnt/user/Fotos'], ['kind-folder', 'item-f1']);
const AKTEN = state(['/mnt/user/Akten'], ['kind-folder', 'item-f2'], '2026-11-29T03:00:00.000Z', 'rechner-b');
const NEXTCLOUD = state(['/dev/shm/unraid-backup/container/nextcloud', '/mnt/user/appdata/nextcloud'], ['kind-docker', 'item-c1']);
const ADGUARD = state(['/mnt/user/appdata/adguard', '/dev/shm/unraid-backup/container/adguard'], ['kind-docker', 'item-c2']);
const WINDOWS = state(['/mnt/user/domains/Windows 11/vdisk1.img', `/dev/shm/unraid-backup/vm/${UUID}`], ['kind-vm', 'item-v1']);
const SETTINGS = state(['/einstellungen.json'], ['kind-app', 'item-a1']);
const ALL = [FOTOS, AKTEN, NEXTCLOUD, ADGUARD, WINDOWS, SETTINGS];

describe('the list of the program', () => {
  it('programFolders lists folders, containers and VMs in three groups, never kind-app, with their names', () => {
    // The order of the states does not matter; each group by name.
    expect(programFolders([...ALL].reverse(), TARGET)).toEqual([
      { itemId: 'f2', name: 'Akten', path: '/mnt/user/Akten', enabled: false, targets: LISTED_IN },
      { itemId: 'f1', name: 'Fotos', path: '/mnt/user/Fotos', enabled: false, targets: LISTED_IN },
      { itemId: 'c2', name: 'adguard', path: '', enabled: false, targets: LISTED_IN, container: true },
      { itemId: 'c1', name: 'nextcloud', path: '', enabled: false, targets: LISTED_IN, container: true },
      { itemId: 'v1', name: 'Windows 11', path: '', enabled: false, targets: LISTED_IN, vm: true },
    ]);
    // Only the settings: nothing to list.
    expect(programFolders([SETTINGS], TARGET)).toEqual([]);
  });

  it('the kind of each itemId is remembered and statesOf filters by it', async () => {
    const reads: string[][] = [];
    let allReads = 0;
    const states: ProgramStates = {
      all: async () => {
        allReads++;
        return ALL;
      },
      of: async (itemId, tags) => {
        reads.push([itemId, ...tags]);
        return ALL.filter((one) => tags.every((tag) => one.tags.includes(tag)));
      },
    };

    // Without the list read first, the kind comes from the list (read once).
    const fresh = new ProgramEntries(states);
    expect(await fresh.kindOf('c1')).toBe('kind-docker');
    expect(allReads).toBe(1);
    expect(await fresh.kindOf('v1')).toBe('kind-vm');
    expect(allReads).toBe(1);

    const entries = new ProgramEntries(states);
    expect((await entries.folders(TARGET)).map((one) => one.itemId)).toEqual(['f2', 'f1', 'c2', 'c1', 'v1']);
    expect(allReads).toBe(2);
    expect(await entries.statesOf('f1')).toEqual([FOTOS]);
    expect(await entries.statesOf('c1')).toEqual([NEXTCLOUD]);
    expect(await entries.statesOf('v1')).toEqual([WINDOWS]);
    expect(reads).toEqual([['f1', 'kind-folder', 'item-f1'], ['c1', 'kind-docker', 'item-c1'], ['v1', 'kind-vm', 'item-v1']]);
    // Remembered: no list is read again for them.
    expect(allReads).toBe(2);
    expect([await entries.kindOf('f1'), await entries.kindOf('c2')]).toEqual(['kind-folder', 'kind-docker']);

    // The settings and an id the target does not hold have no kind and no states; nothing is read with a guessed kind.
    reads.length = 0;
    expect(await entries.kindOf('a1')).toBeNull();
    expect(await entries.statesOf('a1')).toEqual([]);
    expect(await entries.statesOf('f9')).toEqual([]);
    expect(reads).toEqual([]);
  });
});

describe('programReachable', () => {
  const OPENED: OpenedTarget = {
    id: 't1', name: 'Lokale Platte', kind: 'local', repoId: 'a'.repeat(64), access: { location: '/ziel', passwordFile: '/pw' },
    localFolder: '/ziel', firstHostKeys: null,
  };

  /** A repositoryId that counts and answers as `answer` says; `clock.at` is the time the test moves. */
  function setup(answer: () => Promise<string> = async () => OPENED.repoId): { reachable: ReturnType<typeof programReachable>; asked: () => number; clock: { at: number } } {
    const clock = { at: 1_000 };
    let asked = 0;
    const restic = {
      repositoryId: async (): Promise<string> => {
        asked++;
        return answer();
      },
    };
    return { reachable: programReachable(restic, OPENED, LIMITS, () => clock.at), asked: () => asked, clock };
  }

  it('trusts a success until 1 ms before PROGRAM_CHECK_FRESH_MS and asks again at the limit', async () => {
    const { reachable, asked, clock } = setup();
    const signal = new AbortController().signal;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked()).toBe(1);
    clock.at += PROGRAM_CHECK_FRESH_MS - 1;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked()).toBe(1);
    clock.at += 1;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked()).toBe(2);
  });

  it('forget() makes the next call ask again', async () => {
    const { reachable, asked } = setup();
    const signal = new AbortController().signal;
    await reachable(OPENED, signal);
    await reachable(OPENED, signal);
    expect(asked()).toBe(1);
    reachable.forget();
    await reachable(OPENED, signal);
    expect(asked()).toBe(2);
  });

  it('trusts the read that opened the destination, when told its time, and asks again once it is too old or forgotten', async () => {
    const clock = { at: 1_000 };
    let asked = 0;
    const restic = {
      repositoryId: async (): Promise<string> => {
        asked++;
        return OPENED.repoId;
      },
    };
    // Opening read the same id with the same access at 1_000: that read is the first success of this check.
    const reachable = programReachable(restic, OPENED, LIMITS, () => clock.at, clock.at);
    const signal = new AbortController().signal;
    clock.at += PROGRAM_CHECK_FRESH_MS - 1;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked).toBe(0);
    clock.at += 1;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked).toBe(1);

    const forgotten = programReachable(restic, OPENED, LIMITS, () => clock.at, clock.at);
    forgotten.forget();
    await forgotten(OPENED, signal);
    expect(asked).toBe(2);
  });

  it('shares one repositoryId call between two callers at the same time', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { reachable, asked } = setup(async () => {
      await held;
      return OPENED.repoId;
    });
    const signal = new AbortController().signal;
    const both = Promise.all([reachable(OPENED, signal), reachable(OPENED, signal)]);
    release();
    expect(await both).toEqual([{ reachable: true }, { reachable: true }]);
    expect(asked()).toBe(1);
  });

  it('throws OtherTargetError for another repo id than the opened one', async () => {
    const { reachable } = setup(async () => 'b'.repeat(64));
    await expect(reachable(OPENED, new AbortController().signal)).rejects.toBeInstanceOf(OtherTargetError);
  });

  it('answers a failed check as not reachable and keeps nothing of it', async () => {
    let fail = true;
    const { reachable, asked } = setup(async () => {
      if (fail) throw new Error('gone');
      return OPENED.repoId;
    });
    const signal = new AbortController().signal;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: false });
    fail = false;
    expect(await reachable(OPENED, signal)).toEqual({ reachable: true });
    expect(asked()).toBe(2);
  });
});
