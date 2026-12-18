import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunDetail, ServerEvent } from '../../server/src/api-types.ts';
import { LIMITS } from '../../server/src/limits.ts';
import type { RepoAccess, RestoreOutcome } from '../../server/src/restic/client.ts';
import { ResticError } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { ReadGate, TargetBusyError } from '../../server/src/restore/gate.ts';
import { newFolderName } from '../../server/src/restore/paths.ts';
import type { RestoreRequest } from '../../server/src/restore/restore-job.ts';
import { RUNS_KEPT } from './caps.ts';
import { ProgramEvents } from './events.ts';
import type { OpenedTarget } from './open-target.ts';
import { ProgramRestorer } from './restorer.ts';
import { textsFor, type Texts } from './texts.ts';

// The restores of the program, with a stand-in for restic and real folders on this PC (restore-routes.int.test.ts
// restores with the real restic).

const REPO_ID = 'b'.repeat(64);
const STATE_ID = 'c'.repeat(64);
const STATE_TIME = '2026-11-30T09:15:00.000Z';

let base: string;
let parent: string;
let lines: string[];
let events: ServerEvent[];
let restorers: ProgramRestorer[];

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restorer-'));
  parent = path.join(base, 'zurueck');
  fs.mkdirSync(parent);
  fs.mkdirSync(path.join(base, 'ziel'));
  lines = [];
  events = [];
  restorers = [];
});

afterEach(async () => {
  for (const restorer of restorers) await restorer.stop();
  fs.rmSync(base, { recursive: true, force: true });
});

function target(): OpenedTarget {
  const location = path.join(base, 'ziel');
  return {
    id: 't1', name: 'Lokale Platte', kind: 'local', repoId: REPO_ID,
    access: { location, passwordFile: path.join(base, 'passwort') }, localFolder: location, firstHostKeys: null,
  };
}

function request(itemName = 'Fotos'): RestoreRequest & { to: { kind: 'folder'; parent: string } } {
  return {
    targetId: 't1', itemId: 'f1', itemName, stateId: STATE_ID, stateTime: STATE_TIME, treeRoot: '/C/quelle/Fotos', paths: [],
    to: { kind: 'folder', parent },
  };
}

/** restic as a stand-in: the right target, an empty state, and a restore that writes one file. */
function fakeRestic(over: Partial<Record<keyof ReadOnlyRestic, unknown>> = {}): ReadOnlyRestic {
  return {
    repositoryId: async () => REPO_ID,
    listDir: async () => ({ found: true, entries: [], truncated: false }),
    walkTree: async () => ({ stopped: false }),
    restore: async (_repo: RepoAccess, _id: string, _root: string, _includes: string[], into: string): Promise<RestoreOutcome> => {
      fs.writeFileSync(path.join(into, 'a.txt'), 'a');
      return { restored: 1, kept: 0, bytes: 1, failed: [], failedCount: 0 };
    },
    ...over,
  } as unknown as ReadOnlyRestic;
}

function restorerFor(
  platform: NodeJS.Platform = process.platform, restic = fakeRestic(),
  gate = new ReadGate({ drainMs: 100, waitMs: 100, abortWaitMs: 100, readsPerTarget: () => 1 }),
  texts?: Texts,
): ProgramRestorer {
  const programEvents = new ProgramEvents();
  programEvents.on((event) => events.push(event));
  const restorer = new ProgramRestorer({
    restic,
    gate,
    events: programEvents,
    limits: LIMITS,
    log: (line) => lines.push(line),
    platform,
    ...(texts === undefined ? {} : { texts }),
  });
  restorers.push(restorer);
  return restorer;
}

/** The run once it has ended (at most about 2 s). */
async function ended(restorer: ProgramRestorer, runId: string): Promise<RunDetail> {
  for (let i = 0; i < 400; i++) {
    const run = restorer.get(runId);
    if (run !== null && run.result !== null && restorer.running() === null) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the restore did not end');
}

describe('ProgramRestorer', () => {
  it('keeps the last 20 runs and their steps in memory', async () => {
    const restorer = restorerFor();
    const ids: string[] = [];
    for (let i = 0; i < RUNS_KEPT + 1; i++) {
      const runId = await restorer.start(target(), request());
      ids.push(runId);
      await ended(restorer, runId);
    }
    expect(new Set(ids).size).toBe(RUNS_KEPT + 1);
    expect(restorer.get(ids[0]!)).toBeNull();
    for (const runId of ids.slice(1)) {
      const run = restorer.get(runId);
      expect(run).toMatchObject({
        id: runId, kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'f1' }, scopeName: 'Fotos', result: 'ok',
        newBytes: 0, itemCount: 1, areas: ['folders'],
      });
      expect(run!.startedAt).not.toBeNull();
      expect(run!.finishedAt).not.toBeNull();
      expect(run!.steps.map((step) => step.code)).toEqual(['restore_started', 'restore_done']);
      expect(run!.steps.every((step) => step.itemName === 'Fotos')).toBe(true);
    }
    // Each restore made a folder of its own; nothing was written into one that was there.
    expect(fs.readdirSync(parent)).toHaveLength(RUNS_KEPT + 1);
    // The page hears of each run: its progress names the folder and the target, never as a backup of a pair.
    const live = events.filter((event) => event.type === 'run' && event.run !== null);
    expect(live[0]).toEqual({
      type: 'run',
      run: {
        id: ids[0], itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0,
        restore: { itemName: 'Fotos', targetName: 'Lokale Platte', doneBytes: 0, totalBytes: 0 },
      },
    });
    expect(events.at(-2)).toEqual({ type: 'run', run: null });
    expect(events.at(-1)).toEqual({ type: 'changed', what: 'runs' });
    expect(restorer.running()).toBeNull();
  });

  it('names the area of a container or a VM in the run and passes sparse on to restic', async () => {
    const opts: unknown[] = [];
    const restorer = restorerFor(process.platform, fakeRestic({
      restore: async (_repo: RepoAccess, _id: string, _root: string, _includes: string[], into: string, _overwrite: string, given: unknown) => {
        opts.push(given);
        fs.writeFileSync(path.join(into, 'vdisk1.img'), 'platte');
        return { restored: 1, kept: 0, bytes: 6, failed: [], failedCount: 0 };
      },
    }));
    const container = await restorer.start(target(), { ...request('nextcloud'), itemId: 'c1', area: 'docker' });
    expect(await ended(restorer, container)).toMatchObject({ result: 'ok', scopeName: 'nextcloud', areas: ['docker'] });
    const vm = await restorer.start(target(), {
      ...request('Windows 11'), itemId: 'v1', area: 'vms', treeRoot: '/mnt/user/domains/Windows 11', paths: ['/vdisk1.img'], sparse: true,
    });
    expect(await ended(restorer, vm)).toMatchObject({ result: 'ok', scopeName: 'Windows 11', areas: ['vms'] });
    // Only the disk file without its empty parts.
    expect(opts.map((one) => (one as { sparse?: boolean }).sparse)).toEqual([undefined, true]);
    expect(fs.readdirSync(parent).filter((name) => name.startsWith('Windows 11'))).toHaveLength(1);
  });

  it('writes no owner step and names the folder for Windows', async () => {
    const restorer = restorerFor('win32');
    const runId = await restorer.start(target(), request('Fotos: 2024'));
    const run = await ended(restorer, runId);
    const name = newFolderName('Fotos_ 2024', STATE_TIME, 1);
    expect(fs.readdirSync(parent)).toEqual([name]);
    expect(run.result).toBe('ok');
    expect(run.scopeName).toBe('Fotos: 2024');
    expect(run.steps.map((step) => step.code)).toEqual(['restore_started', 'restore_done']);
    expect(run.steps.at(-1)!.data.destination).toBe(path.join(fs.realpathSync(parent), name));
    expect(fs.readFileSync(path.join(parent, name, 'a.txt'), 'utf8')).toBe('a');
    // F24 and the ruling on it: the folder keeps the rights mkdir gave it, the owner's alone, not those of its parent.
    if (process.platform !== 'win32') {
      fs.chmodSync(parent, 0o755);
      const second = await restorer.start(target(), request('Fotos: 2024'));
      expect((await ended(restorer, second)).steps.map((step) => step.code)).not.toContain('restore_owner_not_set');
      expect(fs.statSync(path.join(parent, newFolderName('Fotos_ 2024', STATE_TIME, 2))).mode & 0o777).toBe(0o700);
    }
  });

  it('names the new folder in the language the program speaks, as its page promises it', async () => {
    const english = restorerFor(process.platform, fakeRestic(), undefined, textsFor('en'));
    expect((await ended(english, await english.start(target(), request('Fotos')))).result).toBe('ok');
    expect(fs.readdirSync(parent)).toEqual([newFolderName('Fotos', STATE_TIME, 1, 'en')]);
    expect(newFolderName('Fotos', STATE_TIME, 1, 'en')).toContain(' (version ');
    fs.rmSync(path.join(parent, newFolderName('Fotos', STATE_TIME, 1, 'en')), { recursive: true });
    const german = restorerFor(process.platform, fakeRestic(), undefined, textsFor('de'));
    expect((await ended(german, await german.start(target(), request('Fotos')))).result).toBe('ok');
    expect(fs.readdirSync(parent)).toEqual([newFolderName('Fotos', STATE_TIME, 1, 'de')]);
    expect(newFolderName('Fotos', STATE_TIME, 1, 'de')).toContain(' (Stand ');
  });

  it('keeps what restic or rclone printed for a target over the internet out of the steps and the text window', async () => {
    const restorer = restorerFor('win32', fakeRestic({
      // The narrowing fails with words of rclone (an address, a user); then a restore fails with restic's.
      walkTree: async () => {
        throw new Error('rclone: u123456.your-storagebox.de: geheimer Text');
      },
    }));
    const box: OpenedTarget = { ...target(), id: 't2', name: 'u123456.your-storagebox.de', kind: 'storagebox', localFolder: null };
    const failed = await ended(restorer, await restorer.start(box, request()));
    expect(failed.result).toBe('warning');
    expect(failed.steps.at(-1)).toMatchObject({ code: 'restore_failed', detail: null });

    const writing = restorerFor('linux', fakeRestic({
      restore: async () => {
        throw new ResticError('restore', 'other', 1, 'sftp://u123456@u123456.your-storagebox.de geheimer Text');
      },
    }));
    const broken = await ended(writing, await writing.start(box, request()));
    expect(broken.result).toBe('error');
    expect(broken.steps.at(-1)).toMatchObject({ code: 'restore_failed', detail: null });
    for (const run of [failed, broken]) expect(JSON.stringify(run)).not.toContain('geheim');
    expect(lines.join('\n')).not.toContain('geheim');
    expect(lines).toContain('Zur\u00fcckholen gescheitert: ResticError');
  });

  it('names only a run that exists, also while it waits at the gate of a target over the internet', async () => {
    const box: OpenedTarget = { ...target(), id: 't2', name: 'SFTP', kind: 'sftp', localFolder: null };
    // Admitted once the read that holds the only place has left.
    const gate = new ReadGate({ drainMs: 100, waitMs: 1000, abortWaitMs: 100, readsPerTarget: () => 1 });
    const restorer = restorerFor(process.platform, fakeRestic(), gate);
    const read = await gate.enter('t2');
    const starting = restorer.start(box, request());
    const waiting = restorer.running();
    expect(waiting).not.toBeNull();
    // As the app shows a run that waits for its turn: asked for, not begun, no result.
    expect(restorer.get(waiting!)).toMatchObject({ id: waiting, kind: 'restore', startedAt: null, finishedAt: null, result: null, steps: [] });
    // While it waits for its place it is not yet the run started last (a refusal would take it away again).
    expect(restorer.last()).toBeNull();
    expect(events).toContainEqual({ type: 'changed', what: 'runs' });
    read.leave();
    expect(await starting).toBe(waiting);
    const run = await ended(restorer, waiting!);
    expect([run.result, run.startedAt === null]).toEqual(['ok', false]);

    // Refused at the gate: the request answers target_busy, and no run is left to name.
    const busyGate = new ReadGate({ drainMs: 100, waitMs: 50, abortWaitMs: 100, readsPerTarget: () => 1 });
    const refusing = restorerFor(process.platform, fakeRestic(), busyGate);
    const held = await busyGate.enter('t2');
    const refused = refusing.start(box, request());
    const named = refusing.running();
    expect(refusing.get(named!)).not.toBeNull();
    await expect(refused).rejects.toBeInstanceOf(TargetBusyError);
    expect(refusing.running()).toBeNull();
    expect(refusing.get(named!)).toBeNull();
    // The run started last is the one before (none here; the first restorer's run there).
    expect(refusing.last()).toBeNull();
    expect(restorer.last()).toBe(waiting);
    held.leave();
  });

  it('ends a run that waits at the gate as cancelled (or interrupted) when it is cancelled (or the program ends)', async () => {
    const box: OpenedTarget = { ...target(), id: 't2', name: 'SFTP', kind: 'sftp', localFolder: null };
    for (const how of ['cancel', 'stop'] as const) {
      const gate = new ReadGate({ drainMs: 100, waitMs: 1000, abortWaitMs: 100, readsPerTarget: () => 1 });
      const restorer = restorerFor(process.platform, fakeRestic(), gate);
      const read = await gate.enter('t2');
      events.length = 0;
      const starting = restorer.start(box, request());
      const runId = restorer.running()!;
      expect(restorer.last()).toBeNull();
      if (how === 'cancel') expect(restorer.cancel(runId)).toBe(true);
      else await restorer.stop();
      // The request answers as a started run, never with an error.
      expect(await starting).toBe(runId);
      const end = how === 'cancel' ? 'cancelled' : 'interrupted';
      expect(restorer.running()).toBeNull();
      // Kept as cancelled (interrupted): the run started last, so a page that reloads shows how it ended.
      expect(restorer.last()).toBe(runId);
      const run = restorer.get(runId)!;
      expect(run).toMatchObject({ id: runId, result: end, startedAt: null });
      expect(run.finishedAt).not.toBeNull();
      // Nothing was made or written, and the step says how it ended without a folder.
      expect(run.steps).toEqual([expect.objectContaining({ level: 'warning', code: end, data: {}, detail: null, itemName: 'Fotos' })]);
      expect(fs.readdirSync(parent)).toEqual([]);
      expect(lines).toEqual([]);
      expect(events.at(-1)).toEqual({ type: 'changed', what: 'runs' });
      read.leave();
    }
  });

  it('ends a restore that runs as interrupted when the program stops', async () => {
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const restorer = restorerFor(process.platform, fakeRestic({
      restore: (_repo: RepoAccess, _id: string, _root: string, _includes: string[], _into: string, _overwrite: string, _opts: unknown,
        signal: AbortSignal) => new Promise((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
      }),
    }));
    const runId = await restorer.start(target(), request());
    await writing;
    expect(restorer.running()).toBe(runId);
    await expect(restorer.start(target(), request())).rejects.toMatchObject({ code: 'program_busy' });
    await restorer.stop();
    expect(restorer.running()).toBeNull();
    const run = restorer.get(runId)!;
    expect(run.result).toBe('interrupted');
    expect(run.steps.at(-1)).toMatchObject({ level: 'warning', code: 'interrupted' });
    // After the stop nothing starts any more.
    await expect(restorer.start(target(), request())).rejects.toMatchObject({ code: 'program_busy' });
  });
});
