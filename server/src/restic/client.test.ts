import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KILL_AFTER_MS, limitSignal, RESTIC_VERSION_MS, TimeLimitError } from '../limits.ts';
import {
  APP_SETTINGS_FILE, APP_SETTINGS_TAGS, AppSettingsTooLargeError, COPY_IDS_MAX, escapeInclude, kindTagOf, ResticClient, ResticError, ResticRetryError, RestoreVerifyError, StatesCheckError, type ConfigReadOptions,
  type PreviewItem, type RepoAccess, type RestoreProgress, type SnapshotInfo,
} from './client.ts';
import type { BackupProgress } from './parse.ts';

// Drives the client with a stand-in for the child process, so that cases a real
// restic cannot produce on this machine (killed, full target, no pipes) are covered.

afterEach(() => {
  vi.useRealTimers();
});

type Fake = EventEmitter & {
  pid: number | undefined;
  /** What the client writes to restic's stdin (only saveAppSettings does). */
  stdin: PassThrough | null;
  stdout: PassThrough | null;
  stderr: PassThrough | null;
  /** Every signal the client sent, in order. */
  kills: string[];
  kill: (signal?: NodeJS.Signals | number) => boolean;
};

function fakeChild(opts: { started?: boolean } = {}): Fake {
  const started = opts.started ?? true;
  const kills: string[] = [];
  return Object.assign(new EventEmitter(), {
    pid: started ? 4242 : undefined,
    stdin: started ? new PassThrough() : null,
    stdout: started ? new PassThrough() : null,
    stderr: started ? new PassThrough() : null,
    kills,
    kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
      kills.push(String(signal));
      return true;
    },
  });
}

function clientWith(child: Fake | (() => never)): ResticClient {
  const spawnProcess = (typeof child === 'function' ? child : () => child) as unknown as typeof spawn;
  return new ResticClient({ binary: 'restic', cacheDir: 'cache', spawnProcess });
}

const repo = { location: '/ziel', passwordFile: '/pw' };
/** The id of a stored state. */
const ID = 'c'.repeat(64);
const restoreOpts = { silenceMs: 1000, verifyMs: (): number => 5000 };

describe('ResticClient with a stand-in process', () => {
  it('reports a restic that could not be started, with no error left uncaught', async () => {
    const child = fakeChild({ started: false });
    const failed = clientWith(child).version().catch((e: unknown) => e);
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })));
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'other', detail: expect.stringContaining('EMFILE') });
  });

  it('reports a restic that is not there as not_installed even without pipes', async () => {
    const child = fakeChild({ started: false });
    const failed = clientWith(child).version().catch((e: unknown) => e);
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn restic ENOENT'), { code: 'ENOENT' })));
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'not_installed' });
  });

  it('reports a spawn that throws', async () => {
    const throwing = (): never => {
      throw Object.assign(new Error('spawn ENFILE'), { code: 'ENFILE' });
    };
    const failed = await clientWith(throwing).version().catch((e: unknown) => e);
    expect(failed).toMatchObject({ name: 'ResticError', kind: 'other', detail: expect.stringContaining('ENFILE') });
  });

  it('names a restic that was ended by a signal', async () => {
    const child = fakeChild();
    const failed = clientWith(child).unlock(repo).catch((e: unknown) => e);
    process.nextTick(() => child.emit('close', null, 'SIGKILL'));
    const error = await failed;
    expect(error).toMatchObject({ name: 'ResticError', kind: 'killed', exitCode: null });
    expect((error as { detail: string }).detail).toMatch(/^Beendet durch Signal SIGKILL/);
  });

  it('names a full target by what restic printed', async () => {
    const child = fakeChild();
    const failed = clientWith(child).unlock(repo).catch((e: unknown) => e);
    process.nextTick(() => {
      const line = JSON.stringify({ message_type: 'exit_error', code: 1, message: 'Fatal: write x: No space left on device' });
      child.stderr!.write(`${line}\n`);
      child.stderr!.end();
      child.stdout!.end();
      child.emit('close', 1, null);
    });
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'target_full', exitCode: 1 });
  });
});

/**
 * A client whose process is a stand-in; `spawned.args` is filled by the start, `spawned.count` counts starts,
 * `lines` holds what the client logs.
 */
function recording(): { client: ResticClient; child: Fake; spawned: { args: string[]; count: number }; lines: string[] } {
  const child = fakeChild();
  const spawned = { args: [] as string[], count: 0 };
  const lines: string[] = [];
  const spawnProcess = ((_bin: string, args: string[]) => {
    spawned.args = args;
    spawned.count++;
    return child;
  }) as unknown as typeof spawn;
  const client = new ResticClient({ binary: 'restic', cacheDir: 'cache', spawnProcess, log: (line) => lines.push(line) });
  return { client, child, spawned, lines };
}

/** Ends the stand-in process well, after it printed `output`. */
function finish(child: Fake, output = ''): void {
  process.nextTick(() => {
    if (output !== '') child.stdout!.write(output);
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', 0, null);
  });
}

const keep = { daily: 7, weekly: 4, monthly: 12 };
const tags = ['kind-folder', 'item-1'];

describe('forget with a stand-in process', () => {
  it('limits forget to the tags and never groups', async () => {
    const { client, child, spawned } = recording();
    const done = client.forget(repo, { tags: ['kind-folder', 'item-1'], keep });
    finish(child);
    expect(await done).toEqual({ removed: 0, kept: 0 });
    expect(spawned.args).toEqual([
      'forget',
      '--json',
      `--repo=${repo.location}`,
      '--tag=kind-folder,item-1',
      '--group-by=',
      '--keep-daily=7',
      '--keep-weekly=4',
      '--keep-monthly=12',
    ]);
  });

  it('takes the tags of a container as well, and no other kind', async () => {
    const { client, child, spawned } = recording();
    const done = client.forget(repo, { tags: ['kind-docker', 'item-abc'], keep });
    finish(child);
    expect(await done).toEqual({ removed: 0, kept: 0 });
    expect(spawned.args).toContain('--tag=kind-docker,item-abc');
    const refusing = recording();
    for (const bad of [['kind-x', 'item-abc'], ['kind-docker'], ['kind-docker', 'item-abc', 'x']]) {
      await expect(refusing.client.forget(repo, { tags: bad, keep })).rejects.toBeInstanceOf(TypeError);
      await expect(refusing.client.forgetAll(repo, bad)).rejects.toBeInstanceOf(TypeError);
    }
    expect(refusing.spawned.count).toBe(0);
  });

  it('gives the kind tag of an area', () => {
    expect(kindTagOf('folders')).toBe('kind-folder');
    expect(kindTagOf('docker')).toBe('kind-docker');
  });

  it('forget accepts kind-vm and refuses kind-x', async () => {
    const { client, child, spawned } = recording();
    const done = client.forget(repo, { tags: ['kind-vm', 'item-abc'], keep });
    finish(child);
    expect(await done).toEqual({ removed: 0, kept: 0 });
    expect(spawned.args).toContain('--tag=kind-vm,item-abc');
    const all = recording();
    const gone = all.client.forgetAll(repo, ['kind-vm', 'item-abc']);
    finish(all.child);
    expect(await gone).toEqual({ removed: 0, kept: 0 });
    expect(all.spawned.args).toContain('--unsafe-allow-remove-all');
    const refusing = recording();
    for (const bad of [['kind-x', 'item-abc'], ['kind-vms', 'item-abc'], ['kind-vm'], ['item-abc', 'kind-vm']]) {
      await expect(refusing.client.forget(repo, { tags: bad, keep })).rejects.toBeInstanceOf(TypeError);
      await expect(refusing.client.forgetAll(repo, bad)).rejects.toBeInstanceOf(TypeError);
    }
    const error = await refusing.client.forget(repo, { tags: ['kind-x', 'item-abc'], keep }).catch((e: unknown) => e);
    expect((error as Error).message).toContain('kind-folder, kind-docker or kind-vm');
    expect(refusing.spawned.count).toBe(0);
  });

  it('kindTagOf vms is kind-vm', () => {
    expect(kindTagOf('vms')).toBe('kind-vm');
  });

  it('backup with ignoreInode passes --ignore-inode', async () => {
    const summary = `${JSON.stringify({
      message_type: 'summary', snapshot_id: 'a'.repeat(64), data_added: 5, total_bytes_processed: 100, total_files_processed: 4, total_duration: 1,
    })}\n`;
    const request = { paths: ['/mnt/user/domains/Windows 11/vdisk1.img', '/dev/shm/unraid-backup/vm/x'], excludes: [], tags: ['kind-vm', 'item-1'], host: 'h' };
    const vm = recording();
    const done = vm.client.backup(repo, { ...request, ignoreInode: true });
    finish(vm.child, summary);
    await done;
    expect(vm.spawned.args.slice(-4)).toEqual(['--ignore-inode', '--', ...request.paths]);
    expect(vm.spawned.args.filter((arg) => arg === '--ignore-inode')).toHaveLength(1);
    for (const ignoreInode of [undefined, false]) {
      const plain = recording();
      const ended = plain.client.backup(repo, { ...request, ...(ignoreInode === undefined ? {} : { ignoreInode }) });
      finish(plain.child, summary);
      await ended;
      expect(plain.spawned.args).not.toContain('--ignore-inode');
      expect(plain.spawned.args.slice(-3)).toEqual(['--', ...request.paths]);
    }
  });

  it('removes all states of one entry only with the explicit flag', async () => {
    const { client, child, spawned } = recording();
    const done = client.forgetAll(repo, tags);
    finish(child, '[{"keep":null,"remove":[{"id":"x"},{"id":"y"}]}]\n');
    expect(await done).toEqual({ removed: 2, kept: 0 });
    expect(spawned.args).toEqual([
      'forget',
      '--json',
      `--repo=${repo.location}`,
      '--tag=kind-folder,item-1',
      '--group-by=',
      '--unsafe-allow-remove-all',
    ]);
  });

  it('refuses output it cannot read', async () => {
    const { client, child } = recording();
    const done = client.forget(repo, { tags, keep }).catch((e: unknown) => e);
    finish(child, 'kein JSON\n');
    expect(await done).toMatchObject({ name: 'ResticError', kind: 'other' });
  });

  const badTags: string[][] = [
    [],
    ['kind-folder'],
    ['item-1'],
    ['kind-folder', 'item-1', 'item-2'],
    ['kind-folder', 'item-a b'],
    ['item-1', 'kind-folder'],
    ['kind-folder', 'item-'],
    ['kind-folder', 'item-1,item-2'],
    ['kind-folder', 'kind-folder'],
  ];

  it.each(badTags.map((t) => [JSON.stringify(t), t] as const))('refuses tags %s before starting anything', async (_name, bad) => {
    const { client, spawned } = recording();
    await expect(client.forget(repo, { tags: bad, keep })).rejects.toBeInstanceOf(TypeError);
    await expect(client.forgetAll(repo, bad)).rejects.toBeInstanceOf(TypeError);
    expect(spawned.count).toBe(0);
  });

  it('refuses keep rules that are no whole numbers or all zero before starting anything', async () => {
    const { client, spawned } = recording();
    for (const bad of [
      { daily: 0, weekly: 0, monthly: 0 },
      { daily: 1.5, weekly: 4, monthly: 12 },
      { daily: -1, weekly: 4, monthly: 12 },
      { daily: 7, weekly: Number.NaN, monthly: 12 },
      { daily: 7, weekly: 4, monthly: Infinity },
      { daily: 7, weekly: 4, monthly: '12' as unknown as number },
    ]) {
      await expect(client.forget(repo, { tags, keep: bad })).rejects.toBeInstanceOf(TypeError);
    }
    expect(spawned.count).toBe(0);
  });

  it('has no way around the checks', async () => {
    const { client, spawned } = recording();
    const internal = client as unknown as Record<string, unknown>;
    expect(internal.forgetRun).toBeUndefined();
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(client))).not.toContain('forgetRun');
    expect(spawned.count).toBe(0);
  });

  it('accepts a single rule that is not zero', async () => {
    const { client, child, spawned } = recording();
    const done = client.forget(repo, { tags, keep: { daily: 0, weekly: 2, monthly: 0 } });
    finish(child);
    await done;
    expect(spawned.args.slice(5)).toEqual(['--keep-daily=0', '--keep-weekly=2', '--keep-monthly=0']);
  });
});

describe('unlock with a stand-in process', () => {
  async function unlockArgs(opts?: { all?: boolean }): Promise<string[]> {
    const { client, child, spawned } = recording();
    const done = client.unlock(repo, opts);
    finish(child);
    await done;
    return spawned.args;
  }

  it('removes stale locks by default and every lock only on request', async () => {
    expect(await unlockArgs()).toEqual(['unlock', '--json', `--repo=${repo.location}`]);
    expect(await unlockArgs({ all: false })).toEqual(['unlock', '--json', `--repo=${repo.location}`]);
    expect(await unlockArgs({ all: true })).toEqual(['unlock', '--json', `--repo=${repo.location}`, '--remove-all']);
  });
});

describe('prune with a stand-in process', () => {
  it('cleans up with the chosen options and nothing else', async () => {
    const { client, child, spawned } = recording();
    const done = client.prune(repo, { maxRepackMiB: 51_200, maxUnusedPercent: 5 });
    finish(child, fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'prune.jsonl'), 'utf8'));
    expect(await done).toEqual({ freedBytes: 208_647_471 });
    expect(spawned.args).toEqual(['prune', '--json', `--repo=${repo.location}`, '--max-unused=5%', '--max-repack-size=51200M']);
  });

  it('repacks nothing with a limit of 0', async () => {
    const { client, child, spawned } = recording();
    const done = client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 });
    finish(child, '{"message_type":"summary","bytes":{"remove_total":0}}\n');
    expect(await done).toEqual({ freedBytes: 0 });
    expect(spawned.args.at(-1)).toBe('--max-repack-size=0M');
  });

  it.each([-1, 1.5, 51_201, Number.NaN])('refuses maxRepackMiB %s before starting anything', async (maxRepackMiB) => {
    const { client, spawned } = recording();
    await expect(client.prune(repo, { maxRepackMiB, maxUnusedPercent: 5 })).rejects.toBeInstanceOf(TypeError);
    expect(spawned.count).toBe(0);
  });

  /** Ends the stand-in process with `code` after it printed nothing. */
  function close(child: Fake, code: number): void {
    process.nextTick(() => {
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', code, null);
    });
  }

  it.each([
    [11, 'locked'],
    [10, 'repo_missing'],
  ] as const)('names exit code %s as %s', async (code, kind) => {
    const { client, child } = recording();
    const failed = client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 }).catch((e: unknown) => e);
    close(child, code);
    expect(await failed).toMatchObject({ name: 'ResticError', kind, exitCode: code });
  });

  const summary = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'prune.jsonl'), 'utf8');

  it('does not trust the summary of a clean-up that failed', async () => {
    const { client, child } = recording();
    const failed = client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 }).catch((e: unknown) => e);
    process.nextTick(() => {
      child.stdout!.write(summary);
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', 1, null);
    });
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'other', exitCode: 1 });
  });

  it('does not trust the summary of a clean-up that was ended', async () => {
    const { client, child } = recording();
    const controller = new AbortController();
    const failed = client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 }, controller.signal).catch((e: unknown) => e);
    process.nextTick(() => {
      child.stdout!.write(summary);
      process.nextTick(() => {
        controller.abort();
        child.stdout!.end();
        child.stderr!.end();
        child.emit('close', null, 'SIGTERM');
      });
    });
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
  });

  it('does not take an end without a summary for a clean-up', async () => {
    const { client, child } = recording();
    const failed = client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 }).catch((e: unknown) => e);
    finish(child, '{"message_type":"status"}\n');
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'other', exitCode: 0 });
  });
});

describe('an aborted call with a stand-in process', () => {
  type Start = (client: ResticClient, signal: AbortSignal) => Promise<unknown>;
  const starts: [string, Start][] = [
    ['forget', (client, signal) => client.forget(repo, { tags, keep }, signal)],
    ['forgetAll', (client, signal) => client.forgetAll(repo, tags, signal)],
    ['unlock', (client, signal) => client.unlock(repo, { signal })],
    ['prune', (client, signal) => client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 }, signal)],
    ['backup', (client, signal) => client.backup(repo, { paths: ['/quelle'], excludes: [], tags, host: 'h' }, undefined, signal)],
  ];

  for (const [name, start] of starts) {
    for (const closeSignal of ['SIGTERM', 'SIGKILL'] as const) {
      it(`ends ${name} as cancelled after an abort, closed by ${closeSignal}, without the signal prefix`, async () => {
        const { client, child } = recording();
        const controller = new AbortController();
        const failed = start(client, controller.signal).catch((e: unknown) => e);
        process.nextTick(() => {
          controller.abort();
          child.stdout!.end();
          child.stderr!.end();
          child.emit('close', null, closeSignal);
        });
        const error = await failed;
        expect(error).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
        expect((error as { detail: string }).detail).not.toContain('Beendet durch Signal');
      });
    }
  }

  it('keeps a success that finishes after the abort', async () => {
    const { client, child } = recording();
    const controller = new AbortController();
    const done = client.forgetAll(repo, tags, controller.signal);
    process.nextTick(() => {
      controller.abort();
      child.stdout!.write('[{"keep":null,"remove":[{}]}]\n');
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', 0, null);
    });
    expect(await done).toEqual({ removed: 1, kept: 0 });
  });

  it('still names a signal that nobody asked for', async () => {
    const { client, child } = recording();
    const failed = client.forget(repo, { tags, keep }).catch((e: unknown) => e);
    process.nextTick(() => child.emit('close', null, 'SIGKILL'));
    expect(await failed).toMatchObject({ kind: 'killed' });
  });
});

describe('time limits with a stand-in process', () => {
  const request = { paths: ['/quelle'], excludes: [], tags, host: 'h' };
  const summary = JSON.stringify({
    message_type: 'summary',
    snapshot_id: 'a'.repeat(64),
    data_added: 5,
    total_bytes_processed: 100,
    total_files_processed: 3,
    total_duration: 1.2,
  });

  function status(numbers: { bytes_done: number; files_done: number; total_bytes: number; total_files: number }): string {
    return JSON.stringify({ message_type: 'status', percent_done: 0.1, ...numbers });
  }

  /** Ends the stand-in process as restic would after a signal or with `code`. */
  function end(child: Fake, code: number | null, signal: string | null): void {
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', code, signal);
  }

  /** Whether `promise` has settled yet. */
  function watch(promise: Promise<unknown>): { settled: boolean } {
    const state = { settled: false };
    void promise.finally(() => {
      state.settled = true;
    });
    return state;
  }

  it('ends a call whose time limit strikes as timed_out, not as cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const failed = client.unlock(repo, { signal: limitSignal(1000) }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual(['SIGTERM']);
    child.stdout!.end(); child.stderr!.end(); child.emit('close', null, 'SIGTERM');
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 1000 });
    expect(lines).toContain('restic unlock: Zeitgrenze von 1 s erreicht');
  });

  it('ends a call that ends on a limit without the signal prefix and gives SIGKILL after KILL_AFTER_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.forget(repo, { tags, keep }, limitSignal(1000)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000 + KILL_AFTER_MS - 1);
    expect(child.kills).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    end(child, null, 'SIGKILL');
    const error = await failed;
    expect(error).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 1000, exitCode: null });
    expect((error as { detail: string }).detail).not.toContain('Beendet durch Signal');
  });

  it('ends a backup in which nothing grows for silenceMs as stalled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    const same = JSON.stringify({ message_type: 'status', bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 });
    for (let i = 0; i < 4; i++) { child.stdout!.write(`${same}\n`); await vi.advanceTimersByTimeAsync(300); }  // erste Zeile ist Fortschritt
    expect(child.kills).toEqual(['SIGTERM']);                                                                 // 1000 ms nach ihr
    child.stdout!.end(); child.stderr!.end(); child.emit('close', null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
  });

  it('strikes the silence exactly silenceMs after the last progress and logs it once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    child.stdout!.write(`${status({ bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 })}\n`);
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, 130, null);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'stalled', limitMs: 1000, exitCode: 130 });
    expect(lines).toEqual(['restic backup: Zeitgrenze der Stille, 1 s ohne Fortschritt']);
  });

  it('starts the silence with restic, before any line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
  });

  it('counts growth in any of the four numbers as progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const done = client.backup(repo, request, undefined, undefined, 1000);
    // Each of the four numbers grows alone in turn, then only total_files for the rest of the 5 s.
    const steps = [
      { bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 },
      { bytes_done: 11, files_done: 1, total_bytes: 100, total_files: 3 },
      { bytes_done: 11, files_done: 2, total_bytes: 100, total_files: 3 },
      { bytes_done: 11, files_done: 2, total_bytes: 101, total_files: 3 },
    ];
    for (let elapsed = 0, i = 0; elapsed < 5000; elapsed += 900, i++) {
      child.stdout!.write(`${status(steps[i] ?? { bytes_done: 11, files_done: 2, total_bytes: 101, total_files: i })}\n`);
      await vi.advanceTimersByTimeAsync(900);
    }
    child.stdout!.write(`${summary}\n`);
    await vi.advanceTimersByTimeAsync(0);
    end(child, 0, null);
    expect(await done).toMatchObject({ snapshotId: 'a'.repeat(64), complete: true });
    expect(child.kills).toEqual([]);
  });

  it('does not count a smaller number after a larger one as progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    child.stdout!.write(`${status({ bytes_done: 50, files_done: 5, total_bytes: 100, total_files: 9 })}\n`);
    await vi.advanceTimersByTimeAsync(500);
    // Lower than before in every number: restic reports again from the start, nothing new.
    child.stdout!.write(`${status({ bytes_done: 10, files_done: 1, total_bytes: 20, total_files: 2 })}\n`);
    await vi.advanceTimersByTimeAsync(500);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'stalled' });
  });

  it('does not count error lines or stderr as progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    child.stdout!.write(`${status({ bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    const error = JSON.stringify({ message_type: 'error', error: { message: 'permission denied' }, during: 'archival', item: '/quelle/x' });
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(300);
      child.stdout!.write(`${error}\n`);
      child.stderr!.write('warning: something odd\n');
    }
    await vi.advanceTimersByTimeAsync(99);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
  });

  // Fix round 1, A: a refusal of the target that rclone (or restic in plain text) printed since the last progress names
  // the end of a backup, also when the silence or restic's own exit ends it after the line left the last 20.
  describe('a refusal of the target since the last progress', () => {
    const LIMIT = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded';
    const FULL = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: The user\u2019s Drive storage quota has been exceeded., storageQuotaExceeded';
    const RETRY = 'Save(<lock/ab474edac9>) returned error, retrying after 1m24.777844126s: unexpected HTTP response (500): 500 Internal Server Error';
    const first = { bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 };

    /** A backup with a silence of 1 s that printed `lines` (stderr) after a first status line, then fell silent. */
    async function silentAfter(lines: string[]): Promise<{ failed: unknown; log: string[] }> {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, child, lines: log } = recording();
      const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
      child.stdout!.write(`${status(first)}\n`);
      await vi.advanceTimersByTimeAsync(0);
      for (const line of lines) child.stderr!.write(`${line}\n`);
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kills).toEqual(['SIGTERM']);
      end(child, 130, null);
      return { failed: await failed, log };
    }

    it('names a full target when the silence strikes after rclone said so', async () => {
      const { failed, log } = await silentAfter([FULL, RETRY]);
      expect(failed).toMatchObject({ name: 'ResticError', kind: 'target_full', exitCode: 130 });
      expect(log).toEqual(['restic backup: Zeitgrenze der Stille, 1 s ohne Fortschritt']);
      // The full target wins over the daily limit, whichever came first.
      expect((await silentAfter([LIMIT, FULL])).failed).toMatchObject({ kind: 'target_full' });
      expect((await silentAfter([FULL, LIMIT])).failed).toMatchObject({ kind: 'target_full' });
    });

    it('names Google\'s daily limit when the silence strikes after rclone said so', async () => {
      const { failed, log } = await silentAfter([LIMIT, RETRY]);
      expect(failed).toMatchObject({ name: 'ResticError', kind: 'upload_limit', exitCode: 130 });
      expect(log).toEqual(['restic backup: Zeitgrenze der Stille, 1 s ohne Fortschritt']);
    });

    it('forgets a refusal that restic got past', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, child } = recording();
      const failed = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
      child.stdout!.write(`${status(first)}\n`);
      child.stderr!.write(`${LIMIT}\n${FULL}\n`);
      await vi.advanceTimersByTimeAsync(500);
      // restic's retry got through: the upload grew.
      child.stdout!.write(`${status({ ...first, bytes_done: 20 })}\n`);
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kills).toEqual(['SIGTERM']);
      end(child, 130, null);
      expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
    });

    it('names the refusal when restic gives up after more than 20 further lines', async () => {
      for (const [line, kind] of [[LIMIT, 'upload_limit'], [FULL, 'target_full']] as const) {
        const { client, child } = recording();
        const failed = client.backup(repo, request, undefined, undefined, 60_000).catch((e: unknown) => e);
        child.stdout!.write(`${status(first)}\n`);
        child.stderr!.write(`${line}\n`);
        // restic prints its status twice a second while it retries: nothing grows.
        for (let i = 0; i < 30; i++) child.stdout!.write(`${status(first)}\n`);
        child.stderr!.write(`${JSON.stringify({ message_type: 'exit_error', code: 1, message: 'unable to create lock in backend: unexpected HTTP response (500): 500 Internal Server Error' })}\n`);
        end(child, 1, null);
        const error = await failed;
        // The last 20 lines hold restic's end, no longer rclone's line.
        expect((error as ResticError).detail).toContain('unable to create lock in backend');
        expect((error as ResticError).detail).not.toContain('googleapi');
        expect(error).toMatchObject({ name: 'ResticError', kind, exitCode: 1, limitMs: null });
      }
      // A full Drive early, the daily limit in the last 20 lines: the remembered full Drive wins over the detail.
      const { client, child } = recording();
      const failed = client.backup(repo, request, undefined, undefined, 60_000).catch((e: unknown) => e);
      child.stdout!.write(`${status(first)}\n`);
      child.stderr!.write(`${FULL}\n`);
      for (let i = 0; i < 30; i++) child.stdout!.write(`${status(first)}\n`);
      child.stderr!.write(`${LIMIT}\n`);
      end(child, 1, null);
      const error = await failed;
      expect((error as ResticError).detail).not.toContain('storageQuotaExceeded');
      expect(error).toMatchObject({ kind: 'target_full', exitCode: 1 });
    });

    it('never takes a refusal from a path', async () => {
      const { failed } = await silentAfter([
        JSON.stringify({ message_type: 'status', percent_done: 0.1, ...first, current_files: ['/quelle/received upload limit error: googleapi: x.txt'] }),
        JSON.stringify({ message_type: 'error', error: { message: 'open /quelle/a, storageQuotaExceeded: permission denied' }, during: 'archival', item: '/quelle/googleapi: Error 403: a, storageQuotaExceeded' }),
        JSON.stringify({ message_type: 'error', error: { message: 'no space left on device' }, during: 'archival', item: '/quelle/no space left on device' }),
      ]);
      expect(failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
    });

    it('stays cancelled when the owner stops a backup that was refused', async () => {
      for (const reason of [undefined, 'stop']) {
        const { client, child } = recording();
        const controller = new AbortController();
        const failed = client.backup(repo, request, undefined, controller.signal, 60_000).catch((e: unknown) => e);
        child.stderr!.write(`${FULL}\n${LIMIT}\n`);
        await new Promise((resolve) => setImmediate(resolve));
        controller.abort(reason);
        expect(child.kills).toEqual(['SIGTERM']);
        end(child, 130, null);
        expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled', limitMs: null });
      }
    });

    // Fix round 2: only Google's two refusals are remembered. The released words count, as released, only in the last
    // 20 lines at restic's own end (they also come from disks that are not the target: the temp folder, the cache).
    it('keeps stalled for a full OneDrive and a full disk when the silence strikes', async () => {
      const oneDrive = 'rclone: 2026/12/02 02:00:00 ERROR : data/3f/3f2a: Failed to copy: quotaLimitReached: Insufficient Space Available';
      const disk = 'Save(<data/3f2a1b>) returned error, retrying after 1.2s: write /mnt/disks/usb/backup/data/3f/3f2a1b: no space left on device';
      for (const line of [oneDrive, disk]) {
        expect((await silentAfter([line])).failed, line).toMatchObject({ kind: 'stalled', limitMs: 1000 });
        // At restic's own end: target_full while the line is among the last 20, as released; not after it left them.
        for (const [further, kind] of [[0, 'target_full'], [30, 'other']] as const) {
          const { client, child } = recording();
          const failed = client.backup(repo, request, undefined, undefined, 60_000).catch((e: unknown) => e);
          child.stdout!.write(`${status(first)}\n`);
          child.stderr!.write(`${line}\n`);
          for (let i = 0; i < further; i++) child.stdout!.write(`${status(first)}\n`);
          end(child, 1, null);
          expect(await failed, `${line} ${further}`).toMatchObject({ kind, exitCode: 1 });
        }
      }
    });

    it('forgets a refusal after restic says the operation got through', async () => {
      const through = 'Save(<data/1a2b3c>) operation successful after 3 retries';
      for (const refusal of [LIMIT, FULL]) {
        expect((await silentAfter([refusal, through])).failed, refusal).toMatchObject({ kind: 'stalled', limitMs: 1000 });
        // restic's own end later, for another reason, with the refusal out of the last 20 lines: what errorKindOf says.
        const { client, child } = recording();
        const failed = client.backup(repo, request, undefined, undefined, 60_000).catch((e: unknown) => e);
        child.stdout!.write(`${status(first)}\n`);
        child.stderr!.write(`${refusal}\n${through}\n`);
        for (let i = 0; i < 30; i++) child.stdout!.write(`${status(first)}\n`);
        child.stderr!.write(`${JSON.stringify({ message_type: 'exit_error', code: 1, message: 'Fatal: unable to save snapshot: something else' })}\n`);
        end(child, 1, null);
        expect(await failed, refusal).toMatchObject({ kind: 'other', exitCode: 1 });
      }
    });

    it('names a full Drive whose reason rclone printed on a later line', async () => {
      const opening = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: The user\'s Drive storage quota has been exceeded.';
      const details = ['rclone: Details:', 'rclone: [', 'rclone:   {', 'rclone:     "reason": "storageQuotaExceeded"', 'rclone:   }', 'rclone: ]', 'rclone: , storageQuotaExceeded'];
      expect((await silentAfter([opening, ...details, RETRY])).failed).toMatchObject({ kind: 'target_full' });
      const more = ['rclone: More details:', 'rclone: Reason: quotaExceeded, Message: The user\'s Drive storage quota has been exceeded.'];
      expect((await silentAfter([opening, ...more, RETRY])).failed).toMatchObject({ kind: 'target_full' });
      // The opening alone is the daily limit; the reason line without it nothing.
      expect((await silentAfter([opening, RETRY])).failed).toMatchObject({ kind: 'upload_limit' });
      expect((await silentAfter(['rclone: , storageQuotaExceeded', RETRY])).failed).toMatchObject({ kind: 'stalled' });
    });
  });

  it('keeps a state whose summary comes after the silence struck', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const done = client.backup(repo, request, undefined, undefined, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual(['SIGTERM']);
    child.stdout!.write(`${summary}\n`);
    await vi.advanceTimersByTimeAsync(0);
    end(child, 130, null);
    expect(await done).toMatchObject({ snapshotId: 'a'.repeat(64), files: 3, complete: true });
  });

  it('refuses a silence limit that is no positive whole number', async () => {
    const { client, spawned } = recording();
    for (const silenceMs of [0, -1, 1.5, Number.NaN]) {
      await expect(client.backup(repo, request, undefined, undefined, silenceMs)).rejects.toBeInstanceOf(TypeError);
    }
    expect(spawned.count).toBe(0);
  });

  it('still calls a cancel cancelled when a limit was given too', async () => {
    for (const reason of [undefined, 'stop']) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, child, lines } = recording();
      const controller = new AbortController();
      const failed = client.unlock(repo, { signal: limitSignal(50, controller.signal) }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20);
      controller.abort(reason);
      expect(child.kills).toEqual(['SIGTERM']);
      // The limit runs out while restic is still ending: nothing changes.
      await vi.advanceTimersByTimeAsync(100);
      expect(child.kills).toEqual(['SIGTERM']);
      end(child, null, 'SIGTERM');
      expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled', limitMs: null });
      expect(lines).toEqual([]);
      vi.useRealTimers();
    }
  });

  it('keeps timed_out when a cancel comes after the limit struck', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const controller = new AbortController();
    const failed = client.unlock(repo, { signal: limitSignal(50, controller.signal) }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'timed_out', limitMs: 50 });
  });

  it('keeps stalled when a cancel comes after the silence struck, and cancelled the other way round', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = recording();
    const controller = new AbortController();
    const stalled = first.client.backup(repo, request, undefined, controller.signal, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    expect(first.child.kills).toEqual(['SIGTERM']);
    end(first.child, null, 'SIGTERM');
    expect(await stalled).toMatchObject({ kind: 'stalled', limitMs: 1000 });

    const second = recording();
    const cancel = new AbortController();
    const cancelled = second.client.backup(repo, request, undefined, cancel.signal, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    cancel.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(second.child.kills).toEqual(['SIGTERM']);
    end(second.child, null, 'SIGTERM');
    expect(await cancelled).toMatchObject({ kind: 'cancelled', limitMs: null });
    expect(second.lines).toEqual([]);
  });

  it('ends a backup on the caller\'s limit as timed_out, not stalled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.backup(repo, request, undefined, limitSignal(500), 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(child.kills).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'timed_out', limitMs: 500 });
  });

  it('rejects a call whose limit struck before it began, without starting restic', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, spawned, lines } = recording();
    const signal = limitSignal(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(client.unlock(repo, { signal })).rejects.toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 1000 });
    await expect(client.backup(repo, request, undefined, signal)).rejects.toMatchObject({ kind: 'timed_out', limitMs: 1000 });
    expect(spawned.count).toBe(0);
    expect(lines).toEqual(['restic unlock: Zeitgrenze von 1 s erreicht', 'restic backup: Zeitgrenze von 1 s erreicht']);
  });

  it('rejects a call that was cancelled before it began without a log line', async () => {
    const { client, spawned, lines } = recording();
    const controller = new AbortController();
    controller.abort();
    await expect(client.unlock(repo, { signal: controller.signal })).rejects.toMatchObject({ kind: 'cancelled', limitMs: null });
    await expect(client.backup(repo, request, undefined, controller.signal)).rejects.toMatchObject({ kind: 'cancelled' });
    expect(spawned.count).toBe(0);
    expect(lines).toEqual([]);
  });

  type Plain = (client: ResticClient, signal: AbortSignal) => Promise<unknown>;
  const plain: [string, Plain][] = [
    ['init', (client, signal) => client.init(repo, signal)],
    ['repositoryId', (client, signal) => client.repositoryId(repo, signal)],
    ['addKey', (client, signal) => client.addKey(repo, '/pw2', signal)],
    ['usedBytes', (client, signal) => client.usedBytes(repo, signal)],
  ];

  it.each(plain)('ends %s on its signal: a cancel as cancelled, a limit as timed_out', async (_name, start) => {
    const cancelling = recording();
    const controller = new AbortController();
    const cancelled = start(cancelling.client, controller.signal).catch((e: unknown) => e);
    controller.abort();
    expect(cancelling.child.kills).toEqual(['SIGTERM']);
    end(cancelling.child, null, 'SIGTERM');
    expect(await cancelled).toMatchObject({ name: 'ResticError', kind: 'cancelled', limitMs: null });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const limited = recording();
    const timedOut = start(limited.client, limitSignal(1000)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(limited.child.kills).toEqual(['SIGTERM']);
    end(limited.child, null, 'SIGTERM');
    expect(await timedOut).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 1000 });
  });

  it('gives version its own limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const failed = client.version().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(RESTIC_VERSION_MS - 1);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: RESTIC_VERSION_MS });
    expect(lines).toContain(`restic version: Zeitgrenze von ${RESTIC_VERSION_MS / 1000} s erreicht`);
  });

  it('stops waiting for a restic that does not end after SIGKILL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const failed = client.unlock(repo, { signal: limitSignal(1000) }).catch((e: unknown) => e);
    const state = watch(failed);
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS);
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The stand-in never sends 'close'.
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 1000, exitCode: null });
    expect(lines).toContain('restic unlock: endet nicht, es wird nicht länger gewartet');
    // Its listeners stay until 'close'; a late 'close' changes nothing and throws nothing.
    expect(child.listenerCount('close')).toBeGreaterThan(0);
    expect(() => end(child, null, 'SIGKILL')).not.toThrow();
  });

  it('stops waiting for a backup that does not end after SIGKILL, and a cancel stays cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const controller = new AbortController();
    const failed = client.backup(repo, request, undefined, controller.signal, 60_000).catch((e: unknown) => e);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2 * KILL_AFTER_MS);
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled', limitMs: null });
    expect(lines).toEqual(['restic backup: endet nicht, es wird nicht länger gewartet']);
  });

  it('passes no line on to the caller once it gave up on restic', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const controller = new AbortController();
    const seen: unknown[] = [];
    const failed = client.backup(repo, request, (p) => seen.push(p), controller.signal, 60_000).catch((e: unknown) => e);
    child.stdout!.write(`${status({ bytes_done: 10, files_done: 1, total_bytes: 100, total_files: 3 })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2 * KILL_AFTER_MS);
    expect(await failed).toMatchObject({ kind: 'cancelled' });
    // The stuck restic comes back to life and prints more.
    child.stdout!.write(`${status({ bytes_done: 20, files_done: 2, total_bytes: 100, total_files: 3 })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);
  });

  it('keeps a state whose summary came before restic was given up on, and calls nothing killed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const done = client.backup(repo, request, undefined, undefined, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    child.stdout!.write(`${summary}\n`);
    // restic hangs after its summary (unlocking on a dying disk): the silence strikes, then the give-up; no 'close'.
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kills).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(2 * KILL_AFTER_MS);
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    const result = await done;
    expect(result).not.toBeInstanceOf(Error);
    expect(result).toMatchObject({ snapshotId: 'a'.repeat(64), files: 3 });
    expect(JSON.stringify(result)).not.toContain('killed');
    expect(lines).toContain('restic backup: endet nicht, es wird nicht länger gewartet');
  });
});

/**
 * A client whose every start is recorded (arguments and environment) and whose stand-in process ends at once with
 * exit code 1 (or with `output` and 0): enough to see what each call would hand restic.
 */
function recordingStarts(output = ''): { client: ResticClient; starts: { args: string[]; env: Record<string, string> }[] } {
  const starts: { args: string[]; env: Record<string, string> }[] = [];
  const spawnProcess = ((_bin: string, args: string[], opts: { env: Record<string, string> }) => {
    starts.push({ args, env: opts.env });
    const child = fakeChild();
    process.nextTick(() => {
      if (output !== '') child.stdout!.write(output);
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', output === '' ? 1 : 0, null);
    });
    return child;
  }) as unknown as typeof spawn;
  return { client: new ResticClient({ binary: 'restic', cacheDir: 'cache', spawnProcess }), starts };
}

describe('a target over rclone with a stand-in process', () => {
  const RCLONE_OPTIONS = ['rclone.program=/usr/local/bin/rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'];
  const overRclone: RepoAccess = {
    location: 'rclone:ziel:ub/ordner',
    passwordFile: '/config/pw',
    env: { RCLONE_CONFIG: '/config/secrets/targets/t1/rclone.conf', RCLONE_CACHE_DIR: '/config/cache/rclone' },
    options: RCLONE_OPTIONS,
    limitUploadKib: 2441,
  };
  const request = { paths: ['/quelle'], excludes: [], tags, host: 'h' };

  const calls: [string, string, (client: ResticClient) => Promise<unknown>][] = [
    ['init', 'init', (client) => client.init(overRclone)],
    ['repositoryId', 'cat', (client) => client.repositoryId(overRclone)],
    ['addKey', 'key', (client) => client.addKey(overRclone, '/config/neu')],
    ['backup', 'backup', (client) => client.backup(overRclone, request)],
    ['snapshots', 'snapshots', (client) => client.snapshots(overRclone)],
    ['usedBytes', 'stats', (client) => client.usedBytes(overRclone)],
    ['forget', 'forget', (client) => client.forget(overRclone, { tags, keep })],
    ['unlock', 'unlock', (client) => client.unlock(overRclone)],
    ['prune', 'prune', (client) => client.prune(overRclone, { maxRepackMiB: 0, maxUnusedPercent: 5 })],
    ['listStates', 'snapshots', (client) => client.listStates(overRclone, ['kind-folder'])],
    ['listDir', 'ls', (client) => client.listDir(overRclone, ID, '/mnt/user/Dokumente', 10)],
    ['walkTree', 'ls', (client) => client.walkTree(overRclone, ID, '/mnt/user/Dokumente', () => true)],
    ['restorePreview', 'restore', (client) => client.restorePreview(overRclone, ID, '/mnt/user/Dokumente', [], '/mnt/user/Dokumente', () => {})],
    ['restore', 'restore', (client) => client.restore(overRclone, ID, '/mnt/user/Dokumente', [], '/mnt/user/Dokumente', 'never', restoreOpts)],
    ['dump', 'dump', (client) => client.dump(overRclone, ID, '/mnt/user/Dokumente/a.txt', 1000).done],
    ['dumpZip', 'dump', (client) => client.dumpZip(overRclone, ID, '/mnt/user/Dokumente', '/Verträge', 1000).done],
    ['dumpTar', 'dump', (client) => client.dumpTar(overRclone, ID, '/mnt/user/Dokumente', '/Verträge', 1000).done],
    ['forgetStates', 'snapshots', (client) => client.forgetStates(overRclone, ['kind-folder', 'item-i1'], [ID], { host: 'unraid' })],
  ];

  it.each(calls)('passes options, the upload limit and the rclone environment to every call: %s', async (_name, command, call) => {
    const { client, starts } = recordingStarts();
    await call(client).catch(() => {});
    expect(starts).toHaveLength(1);
    const { args, env } = starts[0]!;
    for (const option of RCLONE_OPTIONS) {
      expect(args.filter((arg) => arg === `--option=${option}`)).toHaveLength(1);
      // Before the command.
      expect(args.indexOf(`--option=${option}`)).toBeLessThan(args.indexOf(command));
    }
    expect(args).toContain('--option=rclone.program=/usr/local/bin/rclone');
    expect(args.filter((arg) => arg === '--limit-upload=2441')).toHaveLength(1);
    expect(args).toContain(`--repo=${overRclone.location}`);
    expect(env).toMatchObject({ RCLONE_CONFIG: overRclone.env!.RCLONE_CONFIG, RCLONE_CACHE_DIR: overRclone.env!.RCLONE_CACHE_DIR });
    expect(env.RESTIC_PASSWORD_FILE).toBe('/config/pw');
    for (const value of Object.values(overRclone.env!)) {
      expect(args.filter((arg) => arg.includes(value))).toEqual([]);
    }
  });

  it.each(['RCLONE_VERSION', 'PATH', 'RCLONE_CONFIG_ZIEL_TYPE', 'RESTIC_PASSWORD', 'aws_secret'])(
    'refuses an environment other than RCLONE_CONFIG, RCLONE_CACHE_DIR and AWS_: %s', async (key) => {
      const { client, starts } = recordingStarts();
      const bad: RepoAccess = { ...overRclone, env: { ...overRclone.env, [key]: 'x' } };
      await expect(client.unlock(bad)).rejects.toBeInstanceOf(TypeError);
      await expect(client.backup(bad, request)).rejects.toBeInstanceOf(TypeError);
      await expect(client.init(repo, undefined, { chunkerFrom: bad })).rejects.toBeInstanceOf(TypeError);
      expect(starts).toEqual([]);
    });

  it('passes the network of a test to restic and its rclone', async () => {
    // Without the network: the environment as before, byte for byte.
    const plain = recordingStarts();
    await plain.client.unlock(overRclone).catch(() => {});
    const base: Record<string, string> = { RESTIC_CACHE_DIR: 'cache', RESTIC_PROGRESS_FPS: '2' };
    if (process.env.PATH !== undefined) base.PATH = process.env.PATH;
    if (process.env.TZ !== undefined) base.TZ = process.env.TZ;
    const before = {
      ...base, RESTIC_PASSWORD_FILE: '/config/pw', RCLONE_CONFIG: overRclone.env!.RCLONE_CONFIG, RCLONE_CACHE_DIR: overRclone.env!.RCLONE_CACHE_DIR,
    };
    expect(plain.starts[0]!.env).toStrictEqual(before);
    expect(JSON.stringify(plain.starts[0]!.env)).toBe(JSON.stringify(before));

    // With it (Spec G20): the proxy and the certificate for restic, whose rclone inherits them; in no argument.
    const network = { HTTPS_PROXY: 'http://127.0.0.1:3128', RCLONE_CA_CERT: '/tmp/test-google-certs/ca.pem' };
    const withNetwork: RepoAccess = { ...overRclone, env: { ...overRclone.env, ...network } };
    const { client, starts } = recordingStarts();
    await client.unlock(withNetwork).catch(() => {});
    await client.init({ location: '/neu', passwordFile: '/pw' }, undefined, { chunkerFrom: withNetwork }).catch(() => {});
    expect(starts).toHaveLength(2);
    expect(starts[0]!.env).toStrictEqual({ ...before, ...network });
    expect(starts[1]!.env).toMatchObject(network);
    for (const { args } of starts) expect(args.filter((arg) => arg.includes('127.0.0.1') || arg.includes('ca.pem'))).toEqual([]);

    // The list stays narrow: another proxy variable is refused before anything starts (F1).
    for (const key of ['HTTP_PROXY', 'https_proxy', 'NO_PROXY', 'SSL_CERT_FILE']) {
      const refused = recordingStarts();
      await expect(refused.client.unlock({ ...overRclone, env: { ...overRclone.env, [key]: 'x' } }), key).rejects.toBeInstanceOf(TypeError);
      expect(refused.starts, key).toEqual([]);
    }
  });

  it('takes AWS_ variables into the environment', async () => {
    const { client, starts } = recordingStarts();
    const s3: RepoAccess = { location: 's3:https://s3.example/b', passwordFile: '/pw', env: { AWS_ACCESS_KEY_ID: 'id-1', AWS_SECRET_ACCESS_KEY: 'secret-1' } };
    await client.unlock(s3).catch(() => {});
    expect(starts[0]!.env).toMatchObject({ AWS_ACCESS_KEY_ID: 'id-1', AWS_SECRET_ACCESS_KEY: 'secret-1' });
    expect(starts[0]!.args.join(' ')).not.toMatch(/id-1|secret-1/);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses limitUploadKib %s before starting anything', async (limitUploadKib) => {
    const { client, starts } = recordingStarts();
    await expect(client.unlock({ ...repo, limitUploadKib })).rejects.toBeInstanceOf(TypeError);
    await expect(client.backup({ ...repo, limitUploadKib }, request)).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it.each(['rclone.program', '=x', '', '--repo=/anderes', 'rclone.program=/a,b/rclone', 'rclone.program="/x y/rclone"'])(
    'refuses the option %j before starting anything', async (option) => {
    const { client, starts } = recordingStarts();
    await expect(client.unlock({ ...repo, options: [option] })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('passes nothing of rclone for a target on a path', async () => {
    const { client, starts } = recordingStarts();
    await client.unlock(repo).catch(() => {});
    expect(starts[0]!.args).toEqual(['unlock', '--json', `--repo=${repo.location}`]);
    expect(Object.keys(starts[0]!.env).filter((key) => key.startsWith('RCLONE_'))).toEqual([]);
  });

  it('inits with the chunker of another target', async () => {
    const { client, starts } = recordingStarts();
    await client.init({ location: '/b', passwordFile: '/pb' }, undefined, { chunkerFrom: { location: '/a', passwordFile: '/pa' } }).catch(() => {});
    const { args, env } = starts[0]!;
    expect(args).toEqual(['init', '--json', '--repo=/b', '--from-repo=/a', '--copy-chunker-params']);
    expect(env).toMatchObject({ RESTIC_PASSWORD_FILE: '/pb', RESTIC_FROM_PASSWORD_FILE: '/pa' });
  });

  it('takes the rclone options of a source over rclone for a local new target', async () => {
    const { client, starts } = recordingStarts();
    const source: RepoAccess = { location: overRclone.location, passwordFile: '/pa', env: overRclone.env, options: RCLONE_OPTIONS };
    await client.init({ location: '/neu', passwordFile: '/pw' }, undefined, { chunkerFrom: source }).catch(() => {});
    const { args, env } = starts[0]!;
    for (const option of RCLONE_OPTIONS) expect(args.filter((arg) => arg === `--option=${option}`)).toHaveLength(1);
    expect(args).toContain('--repo=/neu');
    expect(args).toContain(`--from-repo=${overRclone.location}`);
    expect(env).toMatchObject({ ...overRclone.env, RESTIC_FROM_PASSWORD_FILE: '/pa', RESTIC_PASSWORD_FILE: '/pw' });

    // Both over rclone with the same file: each option and each variable once.
    const both = recordingStarts();
    await both.client.init({ ...overRclone, location: 'rclone:ziel:ub/neu' }, undefined, { chunkerFrom: source }).catch(() => {});
    for (const option of RCLONE_OPTIONS) expect(both.starts[0]!.args.filter((arg) => arg === `--option=${option}`)).toHaveLength(1);
    expect(both.starts[0]!.env).toMatchObject(overRclone.env!);
  });

  it('refuses two different rclone configs in one call', async () => {
    const { client, starts } = recordingStarts();
    const source: RepoAccess = { ...overRclone, env: { ...overRclone.env, RCLONE_CONFIG: '/config/secrets/targets/t2/rclone.conf' } };
    await expect(client.init(overRclone, undefined, { chunkerFrom: source })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('refuses the same option with two values', async () => {
    const { client, starts } = recordingStarts();
    const source: RepoAccess = { ...overRclone, options: ['rclone.program=/usr/local/bin/rclone', 'rclone.connections=8'] };
    await expect(client.init(overRclone, undefined, { chunkerFrom: source })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('prunes with --max-unused=10%', async () => {
    const { client, starts } = recordingStarts();
    await client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 10 }).catch(() => {});
    expect(starts[0]!.args).toEqual(['prune', '--json', `--repo=${repo.location}`, '--max-unused=10%', '--max-repack-size=0M']);
  });

  it.each([0, 7, 50, '5'])('refuses maxUnusedPercent %j before starting anything', async (bad) => {
    const { client, starts } = recordingStarts();
    await expect(client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: bad as 5 })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('reports totalBytes with the progress', async () => {
    const { client, child } = recording();
    const seen: unknown[] = [];
    const done = client.backup(repo, request, (p) => seen.push(p));
    const line = JSON.stringify({ message_type: 'status', percent_done: 0.25, bytes_done: 25, files_done: 1, total_bytes: 100, total_files: 4 });
    const summary = JSON.stringify({
      message_type: 'summary', snapshot_id: 'a'.repeat(64), data_added: 5, total_bytes_processed: 100, total_files_processed: 4, total_duration: 1,
    });
    finish(child, `${line}\n${summary}\n`);
    await done;
    expect(seen).toEqual([
      { percent: 0.25, filesDone: 1, bytesDone: 25, totalBytes: 100 },
      { percent: 1, filesDone: 4, bytesDone: 100, totalBytes: 100 },
    ]);
  });

  describe('with RCLONE_ variables in the environment of the app', () => {
    const inherited = { RCLONE_VERSION: '1.76.0', RCLONE_CONFIG_X_TYPE: 'local' };
    const before: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [key, value] of Object.entries(inherited)) {
        before[key] = process.env[key];
        process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(inherited)) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    });

    it('keeps inherited RCLONE_ variables away from restic over rclone', async () => {
      const { client, starts } = recordingStarts();
      await client.unlock(overRclone).catch(() => {});
      await client.init({ location: '/neu', passwordFile: '/pw' }, undefined, { chunkerFrom: overRclone }).catch(() => {});
      expect(starts).toHaveLength(2);
      for (const { env } of starts) {
        expect(Object.keys(env)).not.toContain('RCLONE_VERSION');
        expect(Object.keys(env)).not.toContain('RCLONE_CONFIG_X_TYPE');
        expect(env).toMatchObject({ RCLONE_CONFIG: overRclone.env!.RCLONE_CONFIG, RCLONE_CACHE_DIR: overRclone.env!.RCLONE_CACHE_DIR });
      }
    });
  });
});

// ---- Stage 3a: reading, preview, restore, download and deleting by id ----

const r: RepoAccess = { location: '/r', passwordFile: '/pw' };
const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
const DOCS = '/mnt/user/Dokumente';

function fixtureText(name: string): string {
  return fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
}

interface Reply {
  out?: string;
  err?: string;
  code?: number;
}

/**
 * A client whose n-th start gets the n-th reply (exit code 0 unless it says otherwise; a start beyond the replies ends
 * with exit code 1); `starts` holds the arguments of every start.
 */
function scripted(...replies: Reply[]): { client: ResticClient; starts: string[][] } {
  const starts: string[][] = [];
  const spawnProcess = ((_bin: string, args: string[]) => {
    const reply = replies[starts.length] ?? { code: 1 };
    starts.push(args);
    const child = fakeChild();
    process.nextTick(() => {
      if (reply.out !== undefined) child.stdout!.write(reply.out);
      if (reply.err !== undefined) child.stderr!.write(reply.err);
      child.stdout!.end();
      child.stderr!.end();
      // After the output is read, as a real process closes after its pipes.
      setImmediate(() => child.emit('close', reply.code ?? 0, null));
    });
    return child;
  }) as unknown as typeof spawn;
  return { client: new ResticClient({ binary: 'restic', cacheDir: 'cache', spawnProcess }), starts };
}

/** Everything `stream` gives until it closes, and whether it ended (false: destroyed without an end). */
function collect(stream: NodeJS.ReadableStream): Promise<{ text: string; ended: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let ended = false;
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      ended = true;
    });
    stream.on('close', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), ended }));
  });
}

function state(id: string, time: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    time, tree: 'f'.repeat(64), paths: [DOCS], hostname: 'unraid', username: 'root',
    tags: ['kind-folder', 'item-i1', 'name-dokumente'], program_version: 'restic 0.20.0', id, short_id: id.slice(0, 8), ...change,
  };
}

function statusLine(n: { bytes_restored: number; files_restored: number; total_bytes: number; total_files: number }): string {
  return `${JSON.stringify({ message_type: 'status', percent_done: 0.5, ...n })}\n`;
}

const ALL_WRITTEN = statusLine({ bytes_restored: 100, files_restored: 3, total_bytes: 100, total_files: 3 });

/** Ends the stand-in process as restic does after a signal. */
function endBySignal(child: Fake): void {
  child.stdout!.end();
  child.stderr!.end();
  child.emit('close', null, 'SIGTERM');
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the calls of stage 3a with a stand-in process', () => {
  it('builds every reading call with --no-lock, -- and the masked selection', async () => {
    const { client, starts } = scripted({ out: '[]' }, { out: '[]' }, {}, {}, {}, {}, {}, {});
    await client.listStates(r, ['kind-folder', 'item-i1']);
    await client.listStates(r, []);
    await client.listDir(r, ID, DOCS, 10);
    await client.walkTree(r, ID, DOCS, () => true);
    // restorePreview(repo, ID, '/mnt/user/Dokumente', ['/Bild [1].jpg', '/a*'], '/mnt/user/Dokumente', …)
    await client.restorePreview(r, ID, DOCS, ['/Bild [1].jpg', '/a*'], DOCS, () => {});
    await client.restore(r, ID, DOCS, ['/Verträge'], DOCS, 'never', restoreOpts).catch(() => {});
    await client.dump(r, ID, `${DOCS}/a.txt`, 1000).done;
    await client.dumpZip(r, ID, DOCS, '/Verträge', 1000).done;
    expect(starts).toEqual([
      ['snapshots', '--json', '--no-lock', '--repo=/r', '--tag=kind-folder,item-i1'],
      ['snapshots', '--json', '--no-lock', '--repo=/r'],
      ['ls', '--json', '--no-lock', '--repo=/r', ID, '--', DOCS],
      ['ls', '--json', '--no-lock', '--recursive', '--repo=/r', ID, '--', DOCS],
      ['restore', '--json', '--no-lock', '--dry-run', '--verbose=2', '--overwrite=if-changed', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--include=/Bild [[]1].jpg', '--include=/a[*]', '--', `${ID}:/mnt/user/Dokumente`],
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--include=/Verträge', '--', `${ID}:/mnt/user/Dokumente`],
      ['dump', '--no-lock', '--repo=/r', ID, '--', `${DOCS}/a.txt`],
      ['dump', '--no-lock', '--archive=zip', '--repo=/r', `${ID}:${DOCS}`, '--', '/Verträge'],
    ]);
  });

  it('dumps a folder as tar without a lock', async () => {
    const { client, starts } = scripted({}, {});
    await client.dumpTar(r, ID, DOCS, '/Verträge', 1000).done;
    expect(starts).toEqual([['dump', '--no-lock', '--archive=tar', '--repo=/r', `${ID}:${DOCS}`, '--', '/Verträge']]);
    // The same refusals as dumpZip, before anything starts.
    expect(() => client.dumpTar(r, 'latest', DOCS, '/a', 1000)).toThrow(TypeError);
    expect(() => client.dumpTar(r, ID, 'mnt/user', '/a', 1000)).toThrow(TypeError);
    expect(() => client.dumpTar(r, ID, DOCS, '/a//b', 1000)).toThrow(TypeError);
    expect(() => client.dumpTar(r, ID, DOCS, '/a', 0)).toThrow(TypeError);
    expect(starts).toHaveLength(1);
  });

  it('masks * ? [ in a selection as in an exclude', () => {
    expect(escapeInclude('/Bild [1].jpg')).toBe('/Bild [[]1].jpg');
    expect(escapeInclude('/a*?')).toBe('/a[*][?]');
    expect(escapeInclude('/50% neu]')).toBe('/50% neu]');
  });

  it('maps keep to never and replace to if-changed and never passes --delete', async () => {
    const { client, starts } = scripted({}, {}, {}, { out: '[]' }, {}, {}, {}, {}, { out: JSON.stringify([state(ID1, '2026-11-01T03:00:00Z')]) }, {});
    await client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch(() => {});
    await client.restore(r, ID, DOCS, ['/a'], DOCS, 'if-changed', restoreOpts).catch(() => {});
    expect(starts[0]!.filter((arg) => arg.startsWith('--overwrite'))).toEqual(['--overwrite=never']);
    expect(starts[1]!.filter((arg) => arg.startsWith('--overwrite'))).toEqual(['--overwrite=if-changed']);
    await client.restorePreview(r, ID, DOCS, ['/a'], DOCS, () => {});
    await client.listStates(r, ['kind-folder']);
    await client.listDir(r, ID, DOCS, 5);
    await client.walkTree(r, ID, DOCS, () => true);
    await client.dump(r, ID, `${DOCS}/a`, 1000).done;
    await client.dumpZip(r, ID, DOCS, '/a', 1000).done;
    await client.forgetStates(r, ['kind-folder', 'item-i1'], [ID1], { host: 'unraid' });
    expect(starts).toHaveLength(10);
    for (const args of starts) {
      expect(args.filter((arg) => arg.startsWith('--delete') || arg.startsWith('--exclude'))).toEqual([]);
    }
    const before = starts.length;
    await expect(client.restore(r, ID, DOCS, [], DOCS, 'always' as never, restoreOpts)).rejects.toBeInstanceOf(TypeError);
    await expect(client.restore(r, ID, DOCS, [], DOCS, 'if-newer' as never, restoreOpts)).rejects.toBeInstanceOf(TypeError);
    expect(starts).toHaveLength(before);
  });

  it('refuses a selection that leaves the folder', async () => {
    const { client, starts } = scripted({});
    const many = Array.from({ length: 1001 }, (_, i) => `/datei-${i}`);
    for (const includes of [['/../x'], ['/a/./b'], ['a'], ['/a//b'], ['/a\u0000'], ['/a\u0007b'], ['/a/..'], ['/'], [''], many]) {
      await expect(client.restore(r, ID, DOCS, includes, DOCS, 'never', restoreOpts), JSON.stringify(includes.slice(0, 2)))
        .rejects.toBeInstanceOf(TypeError);
      await expect(client.restorePreview(r, ID, DOCS, includes, DOCS, () => {})).rejects.toBeInstanceOf(TypeError);
    }
    for (const target of ['relativ', '', 'a/b', '/mnt/user/a\u0000b']) {
      await expect(client.restore(r, ID, DOCS, [], target, 'never', restoreOpts)).rejects.toBeInstanceOf(TypeError);
      await expect(client.restorePreview(r, ID, DOCS, [], target, () => {})).rejects.toBeInstanceOf(TypeError);
    }
    expect(starts).toEqual([]);
    // 1000 is the most it takes.
    await client.restorePreview(r, ID, DOCS, many.slice(0, 1000), DOCS, () => {});
    expect(starts).toHaveLength(1);
    expect(starts[0]!.filter((arg) => arg.startsWith('--include='))).toHaveLength(1000);
  });

  it('refuses ids, paths in the tree, caps and silences it cannot pass on, before anything starts', async () => {
    const { client, starts } = scripted();
    for (const id of ['c'.repeat(63), 'C'.repeat(64), `${'c'.repeat(64)}x`, 'latest', `-${'c'.repeat(63)}`]) {
      await expect(client.listDir(r, id, DOCS, 5)).rejects.toBeInstanceOf(TypeError);
      await expect(client.restorePreview(r, id, DOCS, [], DOCS, () => {})).rejects.toBeInstanceOf(TypeError);
      expect(() => client.dump(r, id, `${DOCS}/a`, 1000)).toThrow(TypeError);
    }
    for (const treePath of ['mnt/user', '', '-x', `${DOCS}\u0000`]) {
      await expect(client.listDir(r, ID, treePath, 5)).rejects.toBeInstanceOf(TypeError);
      await expect(client.walkTree(r, ID, treePath, () => true)).rejects.toBeInstanceOf(TypeError);
      await expect(client.restore(r, ID, treePath, [], DOCS, 'never', restoreOpts)).rejects.toBeInstanceOf(TypeError);
      expect(() => client.dump(r, ID, treePath, 1000)).toThrow(TypeError);
      expect(() => client.dumpZip(r, ID, treePath, '/a', 1000)).toThrow(TypeError);
    }
    for (const relative of ['a', '/../x', '/a//b', '/a\u0000']) {
      expect(() => client.dumpZip(r, ID, DOCS, relative, 1000)).toThrow(TypeError);
    }
    for (const max of [0, -1, 1.5, Number.NaN]) await expect(client.listDir(r, ID, DOCS, max)).rejects.toBeInstanceOf(TypeError);
    for (const silenceMs of [0, -1, 1.5, Number.NaN]) {
      await expect(client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, silenceMs })).rejects.toBeInstanceOf(TypeError);
      expect(() => client.dump(r, ID, `${DOCS}/a`, silenceMs)).toThrow(TypeError);
    }
    await expect(client.listStates(r, ['kind-folder,item-1'])).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('lists states newest first with sizes from the summary', async () => {
    const recorded = JSON.parse(fixtureText('snapshots-summary.json')) as Record<string, unknown>[];
    // A state without a summary (restic before 0.17 wrote none), between the two recorded ones.
    const old = state(ID1, '2026-12-01T02:59:14.5+01:00');
    const { client } = scripted({ out: JSON.stringify([recorded[0], old, recorded[1]]) });
    const states = await client.listStates(r, ['kind-folder', 'item-i1']);
    expect(states.map((s) => s.id)).toEqual([recorded[1]!.id, ID1, recorded[0]!.id]);
    expect(states[0]).toEqual({
      id: 'ea21deedc8e1c9a8f159bd1ac807f48291538e161644652d9185d54a8b9c6a6c',
      time: '2026-12-01T02:59:14.8016579+01:00',
      tags: ['kind-folder', 'item-i1', 'name-dokumente'],
      paths: [DOCS],
      host: 'unraid',
      tree: '166ce0efce7ccbd61d175c0e48b8562ae6c2bb73a016dc7fe9cc46bc91aa0b0c',
      summary: { sizeBytes: 50, addedBytes: 9160, files: 6, endedAt: '2026-12-01T02:59:15.5264534+01:00' },
    });
    expect(states[1]!.summary).toBeNull();
    expect(states[2]!.summary).toEqual({ sizeBytes: 35, addedBytes: 11767, files: 6, endedAt: '2026-12-01T02:59:14.7669549+01:00' });
  });

  it('orders states of the same time by id', async () => {
    const same = '2026-12-01T03:00:00+01:00';
    const { client } = scripted({ out: JSON.stringify([state(ID1, same), state(ID3, '2026-12-01T02:00:00Z'), state(ID2, same)]) });
    expect((await client.listStates(r, [])).map((s) => s.id)).toEqual([ID3, ID2, ID1]);
  });

  it('lists the direct entries of a folder', async () => {
    const { client } = scripted({ out: fixtureText('ls-dir.jsonl') });
    const listing = await client.listDir(r, ID, DOCS, 100);
    expect(listing.found).toBe(true);
    expect(listing.truncated).toBe(false);
    expect(listing.entries.map((e) => [e.name, e.type])).toEqual([['Bild 1.jpg', 'file'], ['Neu', 'dir'], ['Verträge', 'dir'], ['notiz.txt', 'file']]);
    expect(listing.entries[0]).toEqual({ name: 'Bild 1.jpg', type: 'file', size: 5, mtime: '2026-12-01T02:59:10.8821986+01:00' });
  });

  const node = (p: string, type = 'file'): string => `${JSON.stringify({
    name: p.split('/').at(-1), type, path: p, size: type === 'dir' ? undefined : 1, mtime: '2026-12-01T03:00:00Z', message_type: 'node',
  })}\n`;

  it('takes no entry that lies deeper or beside the folder', async () => {
    const out = node(DOCS, 'dir') + node(`${DOCS}/a.txt`) + node(`${DOCS}/b/c.txt`) + node(`${DOCS}-alt/d.txt`) + node('/mnt/user/e.txt');
    const { client } = scripted({ out });
    const listing = await client.listDir(r, ID, DOCS, 100);
    expect(listing.entries.map((e) => e.name)).toEqual(['a.txt']);
  });

  it('stops listing at the cap and ends restic', async () => {
    const { client, child, spawned } = recording();
    const done = client.listDir(r, ID, DOCS, 3);
    child.stdout!.write(`{"message_type":"snapshot","id":"${ID}"}\n`);
    child.stdout!.write(node(DOCS, 'dir'));
    for (const name of ['a', 'b', 'c', 'd', 'e']) child.stdout!.write(node(`${DOCS}/${name}`));
    await tick();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    const listing = await done;
    expect(listing).toMatchObject({ found: true, truncated: true });
    expect(listing.entries.map((e) => e.name)).toEqual(['a', 'b', 'c']);
    expect(spawned.count).toBe(1);
  });

  it('answers found false for a path the state does not have', async () => {
    const snapshotLine = `{"message_type":"snapshot","id":"${ID}"}\n`;
    const missing = scripted({ out: snapshotLine });
    expect(await missing.client.listDir(r, ID, `${DOCS}/fehlt`, 10)).toEqual({ found: false, entries: [], truncated: false });
    const aFile = scripted({ out: `${snapshotLine}${node(`${DOCS}/notiz.txt`)}` });
    expect(await aFile.client.listDir(r, ID, `${DOCS}/notiz.txt`, 10)).toEqual({ found: false, entries: [], truncated: false });
  });

  it('still ends a listing as cancelled when the caller aborts, and as an error when restic fails', async () => {
    const { client, child } = recording();
    const controller = new AbortController();
    const failed = client.listDir(r, ID, DOCS, 3, controller.signal).catch((e: unknown) => e);
    controller.abort();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled', command: 'ls' });
    const broken = scripted({ code: 1, err: 'Fatal: kaputt\n' });
    expect(await broken.client.listDir(r, ID, DOCS, 3).catch((e: unknown) => e)).toMatchObject({ kind: 'other', command: 'ls' });
  });

  it('walks a tree with paths relative to its root and stops when told', async () => {
    const out = `{"message_type":"snapshot"}\n${node(DOCS, 'dir')}${node(`${DOCS}/Verträge`, 'dir')}${node(`${DOCS}/Verträge/a.pdf`)}${node(`${DOCS}/b.txt`)}`;
    const all = scripted({ out });
    const seen: string[] = [];
    const walked = await all.client.walkTree(r, ID, DOCS, (entry) => {
      seen.push(`${entry.path} ${entry.type}`);
      return true;
    });
    expect(walked).toEqual({ stopped: false });
    expect(seen).toEqual(['/Verträge dir', '/Verträge/a.pdf file', '/b.txt file']);

    const { client, child } = recording();
    const names: string[] = [];
    const done = client.walkTree(r, ID, DOCS, (entry) => {
      names.push(entry.name);
      return names.length < 2;
    });
    child.stdout!.write(out);
    await tick();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await done).toEqual({ stopped: true });
    expect(names).toEqual(['Verträge', 'a.pdf']);
  });

  // Etappe 13 (B5): the whole state for the index, every node with its absolute path.
  it('walks a whole state without a path and a lock, with absolute paths, and ends like walkTree', async () => {
    const out = `{"message_type":"snapshot"}\n${node('/mnt', 'dir')}${node('/mnt/user', 'dir')}${node(DOCS, 'dir')}${node(`${DOCS}/b.txt`)}`;
    const all = scripted({ out });
    const seen: string[] = [];
    expect(await all.client.walkState(r, ID, (one) => {
      seen.push(`${one.path} ${one.name} ${one.type}`);
      return true;
    })).toEqual({ stopped: false });
    expect(all.starts).toEqual([['ls', '--json', '--no-lock', '--recursive', '--repo=/r', ID]]);
    expect(seen).toEqual(['/mnt mnt dir', '/mnt/user user dir', `${DOCS} Dokumente dir`, `${DOCS}/b.txt b.txt file`]);

    const { client, child } = recording();
    let count = 0;
    const stopped = client.walkState(r, ID, () => ++count < 2);
    child.stdout!.write(out);
    await tick();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await stopped).toEqual({ stopped: true });

    const thrower = recording();
    const thrown = thrower.client.walkState(r, ID, () => {
      throw new Error('voll');
    }).catch((err: unknown) => err);
    thrower.child.stdout!.write(out);
    await tick();
    expect(thrower.child.kills).toEqual(['SIGTERM']);
    endBySignal(thrower.child);
    expect(await thrown).toMatchObject({ message: 'voll' });
    await expect(client.walkState(r, 'latest', () => true)).rejects.toBeInstanceOf(TypeError);
  });

  // Found by the review of stage 13: the signal aborts while restic's last lines still lie in the pipe and restic itself
  // has ended with code 0. The lines after the abort are not given on, so the answer lacks its end.
  it('never counts a read ended from outside as read, also when restic ended with code 0', async () => {
    const endOk = (child: Fake): void => {
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', 0, null);
    };
    const walk = recording();
    const walkEnd = new AbortController();
    const seen: string[] = [];
    const walked = walk.client.walkState(r, ID, (one) => {
      seen.push(one.path);
      return true;
    }, walkEnd.signal).catch((err: unknown) => err);
    walk.child.stdout!.write(node('/mnt', 'dir'));
    await tick();
    walkEnd.abort();
    walk.child.stdout!.write(node('/mnt/user', 'dir'));
    await tick();
    endOk(walk.child);
    expect(await walked).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
    expect(seen).toEqual(['/mnt']);

    const list = recording();
    const listEnd = new AbortController();
    const listed = list.client.listDir(r, ID, DOCS, 10, listEnd.signal).catch((err: unknown) => err);
    list.child.stdout!.write(node(DOCS, 'dir') + node(`${DOCS}/a.txt`));
    await tick();
    listEnd.abort();
    list.child.stdout!.write(node(`${DOCS}/b.txt`));
    await tick();
    endOk(list.child);
    expect(await listed).toMatchObject({ name: 'ResticError', kind: 'cancelled' });

    const tree = recording();
    const treeEnd = new AbortController();
    const searched = tree.client.walkTree(r, ID, DOCS, () => true, treeEnd.signal).catch((err: unknown) => err);
    tree.child.stdout!.write(node(DOCS, 'dir'));
    await tick();
    treeEnd.abort();
    await tick();
    endOk(tree.child);
    expect(await searched).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
  });

  it('counts files, not folders, in a preview and a restore', async () => {
    const preview = scripted({ out: fixtureText('restore-dry-run.jsonl') });
    const items: PreviewItem[] = [];
    expect(await preview.client.restorePreview(r, ID, DOCS, [], DOCS, (item) => items.push(item)))
      .toEqual({ restored: 3, updated: 1, unchanged: 2 });
    expect(items.filter((i) => i.isDir).map((i) => i.path).sort()).toEqual(['/Neu', '/Verträge']);
    expect(items).toContainEqual({ path: '/notiz.txt', action: 'updated', isDir: false, size: 21 });
    expect(items).toHaveLength(8);

    // The same lines as a real restore would write them: the restored and the updated file count as restored.
    const real = scripted({ out: fixtureText('restore-dry-run.jsonl') });
    expect(await real.client.restore(r, ID, DOCS, [], DOCS, 'if-changed', restoreOpts)).toEqual({ restored: 4, kept: 2, bytes: 35, failed: [], failedCount: 0 });

    const progress = scripted({ out: fixtureText('restore-progress.jsonl') });
    const reports: RestoreProgress[] = [];
    const outcome = await progress.client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, onProgress: (p) => reports.push(p) });
    expect(outcome).toEqual({ restored: 40, kept: 0, bytes: 83886080, failed: [], failedCount: 0 });
    expect(reports[0]).toEqual({ percent: 0.11971082687377929, doneBytes: 10042072, totalBytes: 83886080, filesDone: 4, totalFiles: 40 });
    expect(reports.at(-1)).toMatchObject({ percent: 1, doneBytes: 83886080, filesDone: 40 });
  });

  it('keeps restoring when reporting the progress throws', async () => {
    const { client } = scripted({ out: fixtureText('restore-progress.jsonl') });
    const outcome = await client.restore(r, ID, DOCS, [], DOCS, 'never', {
      ...restoreOpts,
      onProgress: () => {
        throw new Error('kaputt');
      },
    });
    expect(outcome.restored).toBe(40);
  });

  it('ends a restore that goes silent as stalled and its check at the verify limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = recording();
    const stalled = silent.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    // Growth and entries count as progress until the silence strikes.
    await vi.advanceTimersByTimeAsync(900);
    silent.child.stdout!.write(statusLine({ bytes_restored: 10, files_restored: 1, total_bytes: 100, total_files: 3 }));
    await vi.advanceTimersByTimeAsync(900);
    silent.child.stdout!.write('{"message_type":"verbose_status","action":"restored","item":"/a.txt","size":10}\n');
    await vi.advanceTimersByTimeAsync(900);
    // The same numbers again are no progress.
    silent.child.stdout!.write(statusLine({ bytes_restored: 10, files_restored: 1, total_bytes: 100, total_files: 3 }));
    await vi.advanceTimersByTimeAsync(99);
    expect(silent.child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.child.kills).toEqual(['SIGTERM']);
    endBySignal(silent.child);
    expect(await stalled).toMatchObject({ name: 'ResticError', kind: 'stalled', limitMs: 1000, command: 'restore' });

    const checking = recording();
    const asked: [number, number][] = [];
    const verifyMs = (bytes: number, files: number): number => {
      asked.push([bytes, files]);
      return 5000;
    };
    const timedOut = checking.client.restore(r, ID, DOCS, [], DOCS, 'never', { silenceMs: 1000, verifyMs }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(500);
    checking.child.stdout!.write(ALL_WRITTEN);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([[100, 3]]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(checking.child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(checking.child.kills).toEqual(['SIGTERM']);
    endBySignal(checking.child);
    expect(await timedOut).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 5000, command: 'restore' });
    expect(checking.lines).toContain('restic restore: Zeitgrenze von 5 s erreicht');
  });

  it('does not switch to the check while a total is still 0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const asked: [number, number][] = [];
    const verifyMs = (bytes: number, files: number): number => {
      asked.push([bytes, files]);
      return 5000;
    };
    const failed = client.restore(r, ID, DOCS, [], DOCS, 'never', { silenceMs: 1000, verifyMs }).catch((e: unknown) => e);
    child.stdout!.write(statusLine({ bytes_restored: 0, files_restored: 2, total_bytes: 0, total_files: 2 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toEqual([]);
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await failed).toMatchObject({ kind: 'stalled' });
  });

  it('ends a restore as cancelled when the caller aborts', async () => {
    const { client, child } = recording();
    const controller = new AbortController();
    const failed = client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts, controller.signal).catch((e: unknown) => e);
    child.stdout!.write(ALL_WRITTEN);
    await tick();
    controller.abort();
    endBySignal(child);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled', command: 'restore' });
  });

  it('ends as an error when restic exits non-zero after writing', async () => {
    const verify = scripted({ out: ALL_WRITTEN, code: 1 });
    const failed = await verify.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RestoreVerifyError);
    expect(failed).toMatchObject({ exitCode: 1 });
    expect((failed as Error).message).not.toContain(DOCS);

    const error = (item: string): string =>
      `${JSON.stringify({ message_type: 'error', error: { message: 'open: permission denied' }, during: 'restore', item })}\n`;
    const summary = '{"message_type":"summary","total_files":3,"files_restored":1,"total_bytes":100,"bytes_restored":40}\n';
    const files = scripted({ out: `${ALL_WRITTEN}${error('/a.txt')}${error('/b/c.txt')}${error('/a.txt')}${summary}`, code: 1 });
    expect(await files.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts))
      .toEqual({ restored: 0, kept: 0, bytes: 40, failed: ['/a.txt', '/b/c.txt'], failedCount: 2 });

    const early = scripted({ out: statusLine({ bytes_restored: 10, files_restored: 1, total_bytes: 100, total_files: 3 }), code: 1 });
    const broken = await early.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    expect(broken).toBeInstanceOf(ResticError);
    expect(broken).not.toBeInstanceOf(RestoreVerifyError);
    expect(broken).toMatchObject({ kind: 'other', exitCode: 1, command: 'restore' });

    const noSummary = scripted({ out: ALL_WRITTEN });
    expect(await noSummary.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e))
      .toMatchObject({ name: 'ResticError', kind: 'other', exitCode: 0 });
  });

  const errorLine = (item: string): string =>
    `${JSON.stringify({ message_type: 'error', error: { message: 'open: permission denied' }, during: 'restore', item })}\n`;

  it('fails as a whole when restic ends by a signal or without a summary after error lines', async () => {
    const { client, child } = recording();
    const killed = client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    child.stdout!.write(statusLine({ bytes_restored: 10, files_restored: 1, total_bytes: 100, total_files: 3 }));
    child.stderr!.write(errorLine('/a.txt'));
    await tick();
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', null, 'SIGKILL');
    const error = await killed;
    expect(error).toBeInstanceOf(ResticError);
    expect(error).toMatchObject({ kind: 'killed', exitCode: null, command: 'restore' });

    const fatal = scripted({ out: `${ALL_WRITTEN}${errorLine('/a.txt')}`, err: 'Fatal: unable to load index\n', code: 1 });
    const failed = await fatal.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(ResticError);
    expect(failed).not.toBeInstanceOf(RestoreVerifyError);
    expect(failed).toMatchObject({ kind: 'other', exitCode: 1, command: 'restore' });
  });

  it('keeps the first 20 failed paths and counts all of them', async () => {
    const errors = Array.from({ length: 25 }, (_, i) => errorLine(`/datei-${i}.txt`)).join('');
    const summary = '{"message_type":"summary","total_files":25,"files_restored":0,"total_bytes":100,"bytes_restored":0}\n';
    const { client } = scripted({ out: summary, err: `${errors}${errorLine('/datei-24.txt')}${errorLine('/datei-3.txt')}`, code: 1 });
    const outcome = await client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts);
    expect(outcome.failed).toEqual(Array.from({ length: 20 }, (_, i) => `/datei-${i}.txt`));
    expect(outcome.failedCount).toBe(25);
  });

  it('counts files and bytes found already there as progress while restic hashes them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const failed = client.restore(r, ID, DOCS, [], DOCS, 'if-changed', restoreOpts).catch((e: unknown) => e);
    const hashing = (files: number, bytes: number): string => `${JSON.stringify({
      message_type: 'status', percent_done: 0, total_files: 3, files_restored: 0, files_skipped: files, total_bytes: 100,
      bytes_restored: 0, bytes_skipped: bytes,
    })}\n`;
    child.stdout!.write(hashing(0, 0));
    for (const [files, bytes] of [[0, 10], [1, 10], [1, 20]] as const) {
      await vi.advanceTimersByTimeAsync(900);
      child.stdout!.write(hashing(files, bytes));
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
  });

  it('never counts a path with an error line as restored, whatever its entry line says (probe 15)', async () => {
    const recorded = fixtureText('restore-file-error.linux.jsonl').split('\n').filter((line) => line !== '');
    const errors = recorded.filter((line) => line.includes('"message_type":"error"') || line.includes('"message_type":"exit_error"'));
    const rest = recorded.filter((line) => !errors.includes(line));
    const expected = { restored: 1, kept: 0, bytes: 5, failed: ['/gesperrt/a.txt'], failedCount: 1 };
    // As restic wrote it: entries and summary on stdout, the two error lines of one file on stderr.
    const asRecorded = scripted({ out: `${rest.join('\n')}\n`, err: `${errors.join('\n')}\n`, code: 1 });
    expect(await asRecorded.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts)).toEqual(expected);
    // The error lines before the entry line: the same.
    const errorsFirst = scripted({ out: `${errors.join('\n')}\n${rest.join('\n')}\n`, code: 1 });
    expect(await errorsFirst.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts)).toEqual(expected);
    // Without the summary restic failed as a whole (Important 1).
    const cut = scripted({ out: `${rest.filter((line) => !line.includes('"summary"')).join('\n')}\n`, err: `${errors.join('\n')}\n`, code: 1 });
    expect(await cut.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e)).toBeInstanceOf(ResticError);
  });

  const entry = (action: string, item: string): string => `${JSON.stringify({ message_type: 'verbose_status', action, item, size: 10 })}\n`;
  const shortSummary = '{"message_type":"summary","total_files":2,"files_restored":2,"total_bytes":20,"bytes_restored":20}\n';

  it('takes nothing off for a failed path that never had an entry line', async () => {
    const { client } = scripted({ out: `${entry('restored', '/y.txt')}${shortSummary}`, err: errorLine('/z.txt'), code: 1 });
    expect(await client.restore(r, ID, DOCS, [], DOCS, 'if-changed', restoreOpts))
      .toEqual({ restored: 1, kept: 0, bytes: 20, failed: ['/z.txt'], failedCount: 1 });
  });

  it('takes a failed path off the number its entry line was counted under', async () => {
    // unchanged /x.txt, then its error line (with if-changed restic may still set its metadata), then restored /y.txt.
    const { client } = scripted({ out: `${entry('unchanged', '/x.txt')}${errorLine('/x.txt')}${entry('restored', '/y.txt')}${shortSummary}`, code: 1 });
    expect(await client.restore(r, ID, DOCS, [], DOCS, 'if-changed', restoreOpts))
      .toEqual({ restored: 1, kept: 0, bytes: 20, failed: ['/x.txt'], failedCount: 1 });
    // An updated file with two error lines: off once.
    const twice = scripted({ out: `${entry('updated', '/x.txt')}${errorLine('/x.txt')}${errorLine('/x.txt')}${entry('restored', '/y.txt')}${shortSummary}`, code: 1 });
    expect(await twice.client.restore(r, ID, DOCS, [], DOCS, 'if-changed', restoreOpts))
      .toEqual({ restored: 1, kept: 0, bytes: 20, failed: ['/x.txt'], failedCount: 1 });
  });

  it('lets an error line for a file that fell out of the window neither throw nor make a number negative', async () => {
    const files = 6000;
    const entries = Array.from({ length: files }, (_, i) => entry('restored', `/datei-${i}.txt`)).join('');
    const { client } = scripted({ out: `${entries}${errorLine('/datei-0.txt')}${errorLine(`/datei-${files - 1}.txt`)}${shortSummary}`, code: 1 });
    const outcome = await client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts);
    // The last file is in the window and comes off; the first fell out and stays counted (documented on RestoreOutcome).
    expect(outcome).toEqual({ restored: files - 1, kept: 0, bytes: 20, failed: ['/datei-0.txt', `/datei-${files - 1}.txt`], failedCount: 2 });
    const none = scripted({ out: shortSummary, err: errorLine('/fehlt.txt'), code: 1 });
    expect(await none.client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts)).toMatchObject({ restored: 0, kept: 0, failedCount: 1 });
  });

  it('switches to the check where probe 17 shows it begins', async () => {
    const probe = JSON.parse(fixtureText('probe-17.json')) as {
      statusLines: number; afterLastStatus: { kind: string }[]; dataMiB: number; exitCode?: number;
    };
    // What the probe saw: no status line, entries, then the summary as the last line before the end.
    expect(probe.statusLines).toBe(0);
    expect(probe.afterLastStatus.at(-1)?.kind).toBe('summary');
    const bytes = probe.dataMiB * 1024 * 1024;
    const lines = probe.afterLastStatus.map((entry, i) => (entry.kind === 'summary'
      ? JSON.stringify({ message_type: 'summary', total_files: probe.dataMiB, files_restored: probe.dataMiB, total_bytes: bytes, bytes_restored: bytes })
      : JSON.stringify({ message_type: 'verbose_status', action: 'restored', item: `/zufall-${i}.bin`, size: 1024 * 1024 })));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const asked: [number, number][] = [];
    const verifyMs = (restored: number, files: number): number => {
      asked.push([restored, files]);
      return 5000;
    };
    const failed = client.restore(r, ID, DOCS, [], DOCS, 'never', { silenceMs: 1000, verifyMs }).catch((e: unknown) => e);
    child.stdout!.write(`${lines.join('\n')}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([[bytes, probe.dataMiB]]);
    // Silent beyond silenceMs while restic checks: still running until the limit of the check.
    await vi.advanceTimersByTimeAsync(4999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 5000, command: 'restore' });
  });

  it('keeps running past the silence after the summary until the limit of the check, and ends well', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = recording();
    const done = client.restore(r, ID, DOCS, [], DOCS, 'never', { silenceMs: 1000, verifyMs: () => 5000 });
    child.stdout!.write('{"message_type":"verbose_status","action":"restored","item":"/a.txt","size":10}\n');
    child.stdout!.write('{"message_type":"summary","total_files":1,"files_restored":1,"total_bytes":10,"bytes_restored":10}\n');
    await vi.advanceTimersByTimeAsync(4900);
    expect(child.kills).toEqual([]);
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', 0, null);
    expect(await done).toEqual({ restored: 1, kept: 0, bytes: 10, failed: [], failedCount: 0 });
  });

  it('ends as RestoreVerifyError when restic exits non-zero after its summary without error lines', async () => {
    const summary = '{"message_type":"summary","total_files":1,"files_restored":1,"total_bytes":10,"bytes_restored":10}\n';
    const { client } = scripted({ out: summary, err: '{"message_type":"exit_error","code":1,"message":"Fatal: verification failed"}\n', code: 1 });
    const failed = await client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RestoreVerifyError);
    expect(failed).toMatchObject({ exitCode: 1 });
  });

  const TAGS: ['kind-folder', `item-${string}`] = ['kind-folder', 'item-i1'];

  it('forgetStates deletes nothing when one id is missing, carries other tags, another host or another name', async () => {
    const states = [
      state(ID1, '2026-11-01T03:00:00Z'),
      state(ID2, '2026-11-02T03:00:00Z', { tags: ['kind-folder', 'item-i1', 'name-dokumente', 'x'] }),
      state(ID3, '2026-11-03T03:00:00Z', { hostname: 'anderer' }),
    ];
    const missing = 'd'.repeat(64);
    const cases: [string[], { host: string; name?: string }, StatesCheckError['rule'], string][] = [
      [[ID1, missing], { host: 'unraid' }, 'missing', missing],
      [[ID1, ID2], { host: 'unraid' }, 'tags', ID2],
      [[ID3], { host: 'unraid' }, 'host', ID3],
      [[ID1], { host: 'unraid', name: 'Fotos' }, 'name', ID1],
    ];
    for (const [ids, expected, rule, id] of cases) {
      const { client, starts } = scripted({ out: JSON.stringify(states) }, {});
      const failed = await client.forgetStates(r, TAGS, ids, expected).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(StatesCheckError);
      expect(failed).toMatchObject({ rule, id });
      expect((failed as Error).message).toContain(rule);
      expect((failed as Error).message).toContain(id);
      expect((failed as Error).message).not.toContain(DOCS);
      expect(starts.map((args) => args[0])).toEqual(['snapshots']);
    }
    const { client, starts } = scripted();
    const many = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'));
    for (const ids of [[], many, ['c'.repeat(8)], [ID1, ID1], ['C'.repeat(64)], [`-${'c'.repeat(63)}`]]) {
      await expect(client.forgetStates(r, TAGS, ids, { host: 'unraid' })).rejects.toBeInstanceOf(TypeError);
    }
    for (const tags of [['kind-folder'], ['kind-folder', 'item-1', 'x'], ['item-1', 'kind-folder']]) {
      await expect(client.forgetStates(r, tags as typeof TAGS, [ID1], { host: 'unraid' })).rejects.toBeInstanceOf(TypeError);
    }
    expect(starts).toEqual([]);
  });

  it('forgetStates never passes --tag or --prune beside ids', async () => {
    const states = [state(ID1, '2026-11-01T03:00:00Z'), state(ID2, '2026-11-02T03:00:00Z'), state(ID3, '2026-11-03T03:00:00Z')];
    const { client, starts } = scripted({ out: JSON.stringify(states) }, {});
    const result = await client.forgetStates(r, TAGS, [ID1, ID2], { host: 'unraid', name: 'Dokumente' });
    expect(starts).toEqual([
      ['snapshots', '--json', '--repo=/r', '--tag=kind-folder,item-i1'],
      ['forget', '--json', '--repo=/r', '--', ID1, ID2],
    ]);
    expect(result).toEqual({
      removedIds: [ID1, ID2],
      remaining: [{
        id: ID3, time: '2026-11-03T03:00:00Z', tags: ['kind-folder', 'item-i1', 'name-dokumente'], paths: [DOCS], host: 'unraid', tree: 'f'.repeat(64), summary: null,
      }],
    });
  });

  it('names the command in every ResticError', async () => {
    const states = [state(ID1, '2026-11-01T03:00:00Z')];
    const forget = scripted({ out: JSON.stringify(states) }, { code: 1, err: 'Fatal: kaputt\n' });
    expect(await forget.client.forgetStates(r, TAGS, [ID1], { host: 'unraid' }).catch((e: unknown) => e))
      .toMatchObject({ name: 'ResticError', command: 'forget', exitCode: 1 });
    const snapshots = scripted({ code: 12 });
    expect(await snapshots.client.forgetStates(r, TAGS, [ID1], { host: 'unraid' }).catch((e: unknown) => e))
      .toMatchObject({ name: 'ResticError', command: 'snapshots', kind: 'wrong_password' });
    expect(snapshots.starts).toHaveLength(1);
    expect(new ResticError('cat config', 'other', 1, '').command).toBe('cat config');
  });

  it('streams a dump and rejects done when restic fails or goes silent', async () => {
    const good = recording();
    const call = good.client.dump(r, ID, `${DOCS}/a.txt`, 1000);
    const read = collect(call.stream);
    good.child.stdout!.write('hallo ');
    good.child.stdout!.write('welt\n');
    good.child.stdout!.end();
    good.child.stderr!.end();
    await tick();
    good.child.emit('close', 0, null);
    await call.done;
    expect(await read).toEqual({ text: 'hallo welt\n', ended: true });

    // A failure ends the stream without an end, so that no one takes the part for the whole file.
    const bad = recording();
    const failing = bad.client.dumpZip(r, ID, DOCS, '/Verträge', 1000);
    const partial = collect(failing.stream);
    bad.child.stdout!.write('PK');
    bad.child.stderr!.write('Fatal: cannot dump file: path not found in snapshot\n');
    bad.child.stdout!.end();
    bad.child.stderr!.end();
    await tick();
    bad.child.emit('close', 1, null);
    await expect(failing.done).rejects.toMatchObject({ name: 'ResticError', kind: 'other', exitCode: 1, command: 'dump' });
    expect(await partial).toEqual({ text: 'PK', ended: false });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = recording();
    const stalling = silent.client.dump(r, ID, `${DOCS}/a.txt`, 1000);
    const caught = stalling.done.catch((e: unknown) => e);
    void collect(stalling.stream);
    await vi.advanceTimersByTimeAsync(500);
    silent.child.stdout!.write('x');
    await vi.advanceTimersByTimeAsync(999);
    expect(silent.child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.child.kills).toEqual(['SIGTERM']);
    endBySignal(silent.child);
    expect(await caught).toMatchObject({ name: 'ResticError', kind: 'stalled', limitMs: 1000, command: 'dump' });
  });

  it('leaves no limit line and no timer after a download whose reader lags behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child, lines } = recording();
    const call = client.dump(r, ID, `${DOCS}/a.bin`, 1000);
    // Nobody reads yet: two chunks fill the stream's buffer, the third waits in it untouched when restic ends.
    const chunk = 8 * 1024;
    for (let i = 0; i < 3; i++) child.stdout!.write(Buffer.alloc(chunk, i));
    child.stdout!.end();
    child.stderr!.end();
    await tick();
    child.emit('close', 0, null);
    await call.done;
    await vi.advanceTimersByTimeAsync(5000);
    // The reader comes late; the waiting chunk passes the stream only now.
    const read = collect(call.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(await read).toEqual({ text: expect.any(String), ended: true });
    expect((await read).text.length).toBe(3 * chunk);
    await vi.advanceTimersByTimeAsync(5000);
    expect(lines).toEqual([]);
    expect(child.kills).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends restic at once when the reader closes the stream, as cancelled', async () => {
    const { client, child, lines } = recording();
    const call = client.dump(r, ID, `${DOCS}/a.bin`, 60_000);
    const caught = call.done.catch((e: unknown) => e);
    call.stream.on('data', () => {});
    child.stdout!.write('anfang');
    await tick();
    call.stream.destroy();
    await tick();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    expect(await caught).toMatchObject({ name: 'ResticError', kind: 'cancelled', command: 'dump', limitMs: null });
    expect(lines).toEqual([]);
  });

  it('ends a dump as cancelled when the caller aborts, and leaves no rejection unhandled', async () => {
    const { client, child } = recording();
    const controller = new AbortController();
    const call = client.dump(r, ID, `${DOCS}/a.txt`, 1000, controller.signal);
    controller.abort();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    await expect(call.done).rejects.toMatchObject({ kind: 'cancelled' });
    const aborted = scripted();
    const before = aborted.client.dump(r, ID, `${DOCS}/a.txt`, 1000, AbortSignal.abort());
    await expect(before.done).rejects.toMatchObject({ kind: 'cancelled' });
    expect(aborted.starts).toEqual([]);
    // A call whose done nobody awaits does not end the process with an unhandled rejection.
    scripted({ code: 1 }).client.dump(r, ID, `${DOCS}/a.txt`, 1000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('passes the silence limit and the signal of the caller on to dumpTar', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = recording();
    const stalling = silent.client.dumpTar(r, ID, DOCS, '/Verträge', 1000);
    const caught = stalling.done.catch((e: unknown) => e);
    void collect(stalling.stream);
    await vi.advanceTimersByTimeAsync(999);
    expect(silent.child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.child.kills).toEqual(['SIGTERM']);
    endBySignal(silent.child);
    expect(await caught).toMatchObject({ name: 'ResticError', kind: 'stalled', limitMs: 1000, command: 'dump' });

    const { client, child } = recording();
    const controller = new AbortController();
    const call = client.dumpTar(r, ID, DOCS, '/Verträge', 60_000, controller.signal);
    controller.abort();
    expect(child.kills).toEqual(['SIGTERM']);
    endBySignal(child);
    await expect(call.done).rejects.toMatchObject({ kind: 'cancelled' });
  });
});

describe('restore with excludes (stage 3b)', () => {
  it("leaves the arguments of the app's restore unchanged", async () => {
    const { client, starts } = scripted({}, {});
    await client.restore(r, ID, DOCS, ['/Verträge'], DOCS, 'never', restoreOpts).catch(() => {});
    await client.restore(r, ID, DOCS, [], DOCS, 'if-changed', { ...restoreOpts, excludes: [] }).catch(() => {});
    expect(starts).toEqual([
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--include=/Verträge', '--', `${ID}:/mnt/user/Dokumente`],
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=if-changed', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--', `${ID}:/mnt/user/Dokumente`],
    ]);
  });

  it('restore with sparse passes --sparse and still --verify', async () => {
    const { client, starts } = scripted({}, {}, {});
    const DISK = '/mnt/user/domains/Windows 11';
    await client.restore(r, ID, DISK, ['/vdisk1.img'], '/mnt/cache/domains/.ub-zurueck-12345678', 'never', { ...restoreOpts, sparse: true })
      .catch(() => {});
    await client.restore(r, ID, DISK, ['/vdisk1.img'], '/mnt/cache/domains/.ub-zurueck-12345678', 'never', { ...restoreOpts, sparse: false })
      .catch(() => {});
    await client.restore(r, ID, DOCS, [], DOCS, 'never', restoreOpts).catch(() => {});
    expect(starts).toEqual([
      ['restore', '--json', '--no-lock', '--verify', '--sparse', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/cache/domains/.ub-zurueck-12345678', '--include=/vdisk1.img', '--', `${ID}:${DISK}`],
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/cache/domains/.ub-zurueck-12345678', '--include=/vdisk1.img', '--', `${ID}:${DISK}`],
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--', `${ID}:/mnt/user/Dokumente`],
    ]);
  });

  it('passes excludes masked after the includes and before --', async () => {
    const { client, starts } = scripted({});
    await client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, excludes: ['/Bild [1]', '/a*'] }).catch(() => {});
    expect(starts).toEqual([
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--exclude=/Bild [[]1]', '--exclude=/a[*]', '--', `${ID}:/mnt/user/Dokumente`],
    ]);
  });

  it('refuses includes and excludes together before starting', async () => {
    const { client, starts } = scripted({});
    await expect(client.restore(r, ID, DOCS, ['/a'], DOCS, 'never', { ...restoreOpts, excludes: ['/b'] })).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('refuses an exclude that leaves the folder, before starting', async () => {
    const { client, starts } = scripted({});
    const many = Array.from({ length: 1001 }, (_, i) => `/datei-${i}`);
    for (const excludes of [['/../x'], ['/a/./b'], ['a'], ['/a//b'], ['/a\u0000'], ['/a\u0000b'], ['/'], [''], many]) {
      await expect(client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, excludes }), JSON.stringify(excludes.slice(0, 2)))
        .rejects.toBeInstanceOf(TypeError);
    }
    expect(starts).toEqual([]);
  });

  it('passes an exclude with a control character unchanged, but no include with one', async () => {
    // The folder icon of macOS is named "Icon\r": the program leaves it out on Windows, and only an exclude can name it.
    const { client, starts } = scripted({});
    await client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, excludes: ['/Icon\r', '/a\u0001\u001f\u007fb'] }).catch(() => {});
    expect(starts).toEqual([
      ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', '--repo=/r',
        '--target=/mnt/user/Dokumente', '--exclude=/Icon\r', '--exclude=/a\u0001\u001f\u007fb', '--', `${ID}:/mnt/user/Dokumente`],
    ]);
    const refused = scripted({});
    await expect(refused.client.restore(r, ID, DOCS, [], DOCS, 'never', { ...restoreOpts, excludes: ['/Icon\u0000'] }))
      .rejects.toBeInstanceOf(TypeError);
    for (const include of ['/Icon\r', '/a\u0007b', '/a\u007f']) {
      await expect(refused.client.restore(r, ID, DOCS, [include], DOCS, 'never', restoreOpts), JSON.stringify(include))
        .rejects.toBeInstanceOf(TypeError);
      await expect(refused.client.restorePreview(r, ID, DOCS, [include], DOCS, () => {}), JSON.stringify(include))
        .rejects.toBeInstanceOf(TypeError);
    }
    expect(refused.starts).toEqual([]);
  });
});

describe('copy with a stand-in process', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const SECRET = 'ub-test-kopie-geheim';
  const dest: RepoAccess = { location: '/ziel', passwordFile: '/pw-ziel', limitUploadKib: 500 };
  const source: RepoAccess = { location: '/quelle', passwordFile: '/pw-quelle', limitUploadKib: 900 };
  const SAVED = 'snapshot 1a2b3c4d saved, copied from source snapshot 5e6f7a8b';
  const LIMIT = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded';
  const FULL = 'rclone: 2026/12/03 11:12:15 ERROR : Google drive root \'Unraid-Backup\': Received upload limit error: googleapi: Error 403: The user’s Drive storage quota has been exceeded., storageQuotaExceeded';

  /** Like recording(), but also keeps the environment of the start. */
  function copying(): ReturnType<typeof recording> & { env: () => Record<string, string> } {
    const child = fakeChild();
    const spawned = { args: [] as string[], count: 0 };
    const lines: string[] = [];
    let env: Record<string, string> = {};
    const spawnProcess = ((_bin: string, args: string[], opts: { env: Record<string, string> }) => {
      spawned.args = args;
      spawned.count++;
      env = opts.env;
      return child;
    }) as unknown as typeof spawn;
    const client = new ResticClient({ binary: 'restic', cacheDir: 'cache', spawnProcess, log: (line) => lines.push(line) });
    return { client, child, spawned, lines, env: () => env };
  }

  function progress(done: number, total = 12): string {
    return `[0:04] ${((done / total) * 100).toFixed(2)}%  ${done} / ${total} packs copied`;
  }

  function end(child: Fake, code: number | null, signal: string | null = null): void {
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', code, signal);
  }

  it('copy passes copy --json --repo, the limit of the destination, --from-repo and the ids after --', async () => {
    const { client, child, spawned } = copying();
    const done = client.copy(dest, source, [A, B]);
    finish(child);
    await done;
    expect(spawned.args).toEqual(['copy', '--json', '--repo=/ziel', '--limit-upload=500', '--from-repo=/quelle', '--', A, B]);
    expect(spawned.args.join(' ')).not.toContain('900');
  });

  it('copy sets RESTIC_PASSWORD_FILE and RESTIC_FROM_PASSWORD_FILE', async () => {
    const { client, child, env } = copying();
    const done = client.copy(dest, source, [A]);
    finish(child);
    await done;
    expect(env().RESTIC_PASSWORD_FILE).toBe(dest.passwordFile);
    expect(env().RESTIC_FROM_PASSWORD_FILE).toBe(source.passwordFile);
    expect(env().RESTIC_PROGRESS_FPS).toBe('2');
  });

  it('copy passes no password and no password file as an argument', async () => {
    const { client, child, spawned, env } = copying();
    const done = client.copy({ ...dest, passwordFile: `/pw-ziel` }, source, [A]);
    finish(child);
    await done;
    for (const arg of spawned.args) {
      for (const bad of ['password', '/pw-ziel', '/pw-quelle', SECRET]) expect(arg).not.toContain(bad);
    }
    expect(Object.values(env()).join('\n')).not.toContain(SECRET);
  });

  it('copy with a source over rclone: its RCLONE_CONFIG and the options of both before the command', async () => {
    const { client, child, spawned, env } = copying();
    const rcloneDest: RepoAccess = {
      location: 'rclone:ziel:ub', passwordFile: '/pw-ziel', env: { RCLONE_CONFIG: '/c/rclone.conf' },
      options: ['rclone.program=/x/rclone', 'rclone.connections=4'],
    };
    const rcloneSource: RepoAccess = {
      location: 'rclone:quelle:ub', passwordFile: '/pw-quelle', env: { RCLONE_CONFIG: '/c/rclone.conf' },
      options: ['rclone.program=/x/rclone', 'rclone.args=serve restic --stdio'],
    };
    const done = client.copy(rcloneDest, rcloneSource, [A]);
    finish(child);
    await done;
    expect(env().RCLONE_CONFIG).toBe('/c/rclone.conf');
    const command = spawned.args.indexOf('copy');
    for (const option of ['rclone.program=/x/rclone', 'rclone.connections=4', 'rclone.args=serve restic --stdio']) {
      expect(spawned.args.filter((arg) => arg === `--option=${option}`)).toHaveLength(1);
      expect(spawned.args.indexOf(`--option=${option}`)).toBeLessThan(command);
    }
    expect(spawned.args).toContain('--from-repo=rclone:quelle:ub');
  });

  it('copy with two different RCLONE_CONFIG: TypeError, nothing started', async () => {
    const { client, spawned } = copying();
    const one: RepoAccess = { ...dest, env: { RCLONE_CONFIG: '/c/one.conf' } };
    const two: RepoAccess = { ...source, env: { RCLONE_CONFIG: '/c/two.conf' } };
    await expect(client.copy(one, two, [A])).rejects.toBeInstanceOf(TypeError);
    expect(spawned.count).toBe(0);
  });

  it('copy refuses 0, 21 and doubled ids and an id that is not a full id, before anything starts', async () => {
    const { client, spawned } = copying();
    const many = Array.from({ length: 21 }, (_, i) => i.toString(16).padStart(64, '0'));
    for (const ids of [[], many, [A, A], ['abc'], [A.toUpperCase()], [`${A}x`]]) {
      await expect(client.copy(dest, source, ids)).rejects.toBeInstanceOf(TypeError);
    }
    expect(COPY_IDS_MAX).toBe(20);
    expect(spawned.count).toBe(0);
    const ok = copying();
    const done = ok.client.copy(dest, source, many.slice(0, COPY_IDS_MAX));
    finish(ok.child);
    await done;
    expect(ok.spawned.args.slice(-COPY_IDS_MAX)).toEqual(many.slice(0, COPY_IDS_MAX));
  });

  it('copy refuses a silence that is not a whole number above 0', async () => {
    const { client, spawned } = copying();
    for (const silence of [0, -1, 1.5, Number.NaN]) {
      await expect(client.copy(dest, source, [A], undefined, undefined, silence)).rejects.toBeInstanceOf(TypeError);
    }
    expect(spawned.count).toBe(0);
  });

  it('copy reports progress and returns the saved lines', async () => {
    const { client, child } = copying();
    const seen: { percent: number; packsDone: number; packsTotal: number }[] = [];
    const done = client.copy(dest, source, [A], (p) => seen.push(p));
    child.stdout!.write(`${progress(5)}\r${progress(6)}\r\n${progress(12)}\n`);
    child.stdout!.write(`${SAVED}\nsnapshot 0a0b0c0d saved, copied from source snapshot 0e0f0a0b\n`);
    end(child, 0);
    expect(await done).toEqual({
      saved: [{ id8: '1a2b3c4d', sourceId8: '5e6f7a8b' }, { id8: '0a0b0c0d', sourceId8: '0e0f0a0b' }],
    });
    expect(seen.map((p) => p.packsDone)).toEqual([5, 6, 12]);
    expect(seen.at(-1)).toEqual({ percent: 1, packsDone: 12, packsTotal: 12 });
  });

  it('exit 0 without a saved line: saved is empty', async () => {
    const { client, child } = copying();
    const done = client.copy(dest, source, [A]);
    finish(child, 'Fatal nothing\nnothing to do\n');
    expect(await done).toEqual({ saved: [] });
  });

  it('no growing packs for silenceMs: stalled with its limit; growing packs keep it alive; a line with the same packs does not', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Growing packs keep it alive.
    const alive = copying();
    const aliveDone = alive.client.copy(dest, source, [A], undefined, undefined, 1000).catch((e: unknown) => e);
    for (let i = 1; i <= 4; i++) {
      alive.child.stdout!.write(`${progress(i)}\n`);
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(alive.child.kills).toEqual([]);
    alive.child.stdout!.write(`${SAVED}\n`);
    end(alive.child, 0);
    expect(await aliveDone).toMatchObject({ saved: [{ id8: '1a2b3c4d' }] });

    // The same packs again and again do not.
    const { client, child, lines } = copying();
    const failed = client.copy(dest, source, [A], undefined, undefined, 1000).catch((e: unknown) => e);
    for (let i = 0; i < 4; i++) {
      child.stdout!.write(`${progress(3)}\n`);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, 130);
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'stalled', limitMs: 1000, command: 'copy', exitCode: 130 });
    expect(lines).toEqual(['restic copy: Zeitgrenze der Stille, 1 s ohne Fortschritt']);
  });

  it('starts the silence with restic, before any line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, child } = copying();
    const failed = client.copy(dest, source, [A], undefined, undefined, 1000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(['SIGTERM']);
    end(child, null, 'SIGTERM');
    expect(await failed).toMatchObject({ kind: 'stalled', limitMs: 1000 });
  });

  it('names Google\'s refusal since the last progress when the silence strikes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const [line, kind] of [[LIMIT, 'upload_limit'], [FULL, 'target_full']] as const) {
      const { client, child } = copying();
      const failed = client.copy(dest, source, [A], undefined, undefined, 1000).catch((e: unknown) => e);
      child.stdout!.write(`${progress(1)}\n`);
      child.stderr!.write(`${line}\n`);
      await vi.advanceTimersByTimeAsync(1000);
      end(child, 130);
      expect(await failed, line).toMatchObject({ kind, command: 'copy' });
    }
    // Progress after the refusal forgets it.
    const { client, child } = copying();
    const failed = client.copy(dest, source, [A], undefined, undefined, 1000).catch((e: unknown) => e);
    child.stderr!.write(`${LIMIT}\n`);
    await vi.advanceTimersByTimeAsync(500);
    child.stdout!.write(`${progress(2)}\n`);
    await vi.advanceTimersByTimeAsync(1000);
    end(child, 130);
    expect(await failed).toMatchObject({ kind: 'stalled' });
  });

  it('aborted by the caller: cancelled; by a time limit: timed_out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = copying();
    const controller = new AbortController();
    const cancelled = first.client.copy(dest, source, [A], undefined, controller.signal).catch((e: unknown) => e);
    controller.abort();
    expect(first.child.kills).toEqual(['SIGTERM']);
    end(first.child, 130);
    expect(await cancelled).toMatchObject({ name: 'ResticError', kind: 'cancelled', command: 'copy' });

    const second = copying();
    const limited = second.client.copy(dest, source, [A], undefined, limitSignal(1000)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(second.child.kills).toEqual(['SIGTERM']);
    end(second.child, null, 'SIGTERM');
    expect(await limited).toMatchObject({ kind: 'timed_out', limitMs: 1000, command: 'copy' });
  });

  it('exit 10, 11 and 12: repo_missing, locked, wrong_password', async () => {
    for (const [code, kind] of [[10, 'repo_missing'], [11, 'locked'], [12, 'wrong_password']] as const) {
      const { client, child } = copying();
      const failed = client.copy(dest, source, [A]).catch((e: unknown) => e);
      end(child, code);
      expect(await failed).toMatchObject({ name: 'ResticError', kind, exitCode: code, command: 'copy' });
    }
  });

  it('Google\'s full Drive and daily limit: target_full and upload_limit', async () => {
    for (const [line, kind] of [[FULL, 'target_full'], [LIMIT, 'upload_limit']] as const) {
      const { client, child } = copying();
      const failed = client.copy(dest, source, [A]).catch((e: unknown) => e);
      child.stderr!.write(`${line}\n`);
      end(child, 1);
      expect(await failed, line).toMatchObject({ kind, exitCode: 1, command: 'copy' });
    }
  });

  it('a failed copy logs no line of restic\'s text', async () => {
    const { client, child, lines } = copying();
    const failed = client.copy(dest, source, [A]).catch((e: unknown) => e);
    child.stderr!.write(`Fatal: unable to open repository at /quelle: ${SECRET}\n`);
    end(child, 1);
    const error = await failed;
    expect(error).toMatchObject({ kind: 'other', exitCode: 1 });
    expect((error as Error).message).toBe('restic copy: other (exit code 1)');
    expect(lines).toEqual([]);
  });
});

describe('repositoryConfig and stateSize with a stand-in process', () => {
  const ID64 = 'e'.repeat(64);
  const target: RepoAccess = { location: '/ziel', passwordFile: '/pw-ziel', limitUploadKib: 500 };

  it('repositoryConfig passes cat config --json --no-lock and gives id and polynomial', async () => {
    const { client, child, spawned } = recording();
    const done = client.repositoryConfig(target);
    finish(child, fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'cat-config.jsonl'), 'utf8'));
    expect(await done).toEqual({
      id: 'fbebbebacbc7e9b00d1f845accbaa1f68a678d39cc4a7f5690d6f23fb6549460',
      chunkerPolynomial: '2438eaeab5161b',
    });
    expect(spawned.args).toEqual(['cat', 'config', '--json', '--no-lock', '--repo=/ziel', '--limit-upload=500']);
  });

  it('repositoryId gives the id of the config', async () => {
    const { client, child } = recording();
    const done = client.repositoryId(target);
    finish(child, `{"version":2,"id":"${ID64}","chunker_polynomial":"2438eaeab5161b"}
`);
    expect(await done).toBe(ID64);
  });

  it('stateSize passes stats --json --mode=raw-data --no-lock, the target and -- <id>, and gives total_size', async () => {
    const { client, child, spawned } = recording();
    const done = client.stateSize(target, ID);
    finish(child, '{"total_size":12345,"total_file_count":0,"total_blob_count":3}\n');
    expect(await done).toBe(12345);
    expect(spawned.args).toEqual(['stats', '--json', '--mode=raw-data', '--no-lock', '--repo=/ziel', '--limit-upload=500', '--', ID]);
  });

  it('stateSize refuses an id that is not a full id', async () => {
    const { client, spawned } = recording();
    for (const bad of ['', 'abc', ID.toUpperCase(), `${ID}0`, '-- --json']) {
      await expect(client.stateSize(target, bad)).rejects.toBeInstanceOf(TypeError);
    }
    expect(spawned.count).toBe(0);
  });
});

describe('endAtRetry of cat config with a stand-in process (SD6)', () => {
  const ID64 = 'e'.repeat(64);
  const target: RepoAccess = { location: 's3:https://s3.example.test/backup/unraid-backup', passwordFile: '/pw-ziel' };
  const CONFIG = `{"version":2,"id":"${ID64}","chunker_polynomial":"2438eaeab5161b"}\n`;
  /** What restic 0.20.0 prints while it retries a refused `cat config` at an S3 store (Probe P1), and does not end. */
  const RETRY = 'Stat(<config/>) returned error, retrying after 1.2s: Stat: The specified bucket does not exist';
  const RETRY_2 = 'Stat(<config/>) returned error, retrying after 2.6s: Stat: The specified bucket does not exist';
  type Read = (client: ResticClient, signal?: AbortSignal, opts?: ConfigReadOptions) => Promise<unknown>;
  const reads: [string, Read][] = [
    ['repositoryConfig', (client, signal, opts) => client.repositoryConfig(target, signal, opts)],
    ['repositoryId', (client, signal, opts) => client.repositoryId(target, signal, opts)],
  ];

  /** A restic that goes on until it is ended: kill() closes it with that signal, a tick later. */
  function retrying(): ReturnType<typeof recording> {
    const recorded = recording();
    const { child } = recorded;
    child.kill = (signal: NodeJS.Signals | number = 'SIGTERM') => {
      child.kills.push(String(signal));
      process.nextTick(() => {
        child.stdout!.end();
        child.stderr!.end();
        child.emit('close', null, String(signal));
      });
      return true;
    };
    return recorded;
  }

  /** Prints `lines` on stderr (and `out` on stdout), then, a moment later, ends with `code`. */
  function printThenEnd(child: Fake, lines: string[], code: number, out = ''): void {
    process.nextTick(() => {
      for (const line of lines) child.stderr!.write(`${line}\n`);
      if (out !== '') child.stdout!.write(out);
      setImmediate(() => {
        child.stdout!.end();
        child.stderr!.end();
        setImmediate(() => child.emit('close', code, null));
      });
    });
  }

  for (const [name, read] of reads) {
    it(`endAtRetry true ends restic at that line with a ResticRetryError (${name})`, async () => {
      const { client, child, lines } = retrying();
      const asked: string[] = [];
      const failed = read(client, undefined, { endAtRetry: (line) => { asked.push(line); return true; } }).catch((e: unknown) => e);
      process.nextTick(() => {
        child.stderr!.write('{"message_type":"status"}\n');
        child.stderr!.write(`${RETRY}\n`);
        child.stderr!.write(`${RETRY_2}\n`);
      });
      const error = await failed;
      expect(error).toBeInstanceOf(ResticRetryError);
      expect(error).toBeInstanceOf(ResticError);
      expect((error as ResticRetryError).line).toBe(RETRY);
      // At once, as an abort: SIGTERM, and the line after it is not asked.
      expect(child.kills).toEqual(['SIGTERM']);
      expect(asked).toEqual([RETRY]);
      expect(lines).toEqual([]);
    });
  }

  it('endAtRetry false or a throw lets restic go on', async () => {
    for (const [name, read] of reads) {
      const { client, child } = retrying();
      let calls = 0;
      const done = read(client, undefined, {
        endAtRetry: () => {
          calls++;
          if (calls === 1) return false;
          throw new Error('kaputt');
        },
      });
      printThenEnd(child, [RETRY, RETRY_2], 0, CONFIG);
      const answer = await done;
      expect(name === 'repositoryId' ? answer : (answer as { id: string }).id, name).toBe(ID64);
      expect(calls, name).toBe(2);
      expect(child.kills, name).toEqual([]);
    }
  });

  it('endAtRetry is asked only with retry lines', async () => {
    const { client, child } = retrying();
    const asked: string[] = [];
    const failed = client.repositoryConfig(target, undefined, { endAtRetry: (line) => { asked.push(line); return false; } }).catch((e: unknown) => e);
    process.nextTick(() => {
      child.stdout!.write('Stat(<config/>) returned error, retrying after 500ms: auf stdout\n');
      printThenEnd(child, ['', 'repository abc opened', 'returned error', RETRY, 'Fatal: unable to open config file: Stat: The specified bucket does not exist'], 1);
    });
    const error = await failed;
    expect(asked).toEqual(['Stat(<config/>) returned error, retrying after 500ms: auf stdout', RETRY]);
    // restic's own end stays what it was.
    expect(error).toBeInstanceOf(ResticError);
    expect(error).not.toBeInstanceOf(ResticRetryError);
    expect(error).toMatchObject({ kind: 'other', exitCode: 1, command: 'cat config' });
  });

  it('a ResticRetryError has kind other, no detail, and its message names no text of restic', async () => {
    const { client, child } = retrying();
    const failed = client.repositoryId(target, undefined, { endAtRetry: () => true }).catch((e: unknown) => e);
    process.nextTick(() => {
      child.stderr!.write('repository abc opened (version 2)\n');
      child.stderr!.write(`${RETRY}\n`);
    });
    const error = (await failed) as ResticRetryError;
    expect(error).toMatchObject({ name: 'ResticRetryError', command: 'cat config', kind: 'other', exitCode: null, detail: '', limitMs: null });
    expect(error.message).toBe('restic cat config: other (retry)');
    expect(error.line).toBe(RETRY);
    // Nothing of restic's text where an error is usually shown, logged or answered.
    const shown = `${String(error)} ${error.stack ?? ''} ${JSON.stringify(error)} ${JSON.stringify({ ...error })}`;
    for (const word of ['Stat(', 'bucket', 'retrying', 'repository abc']) expect(shown).not.toContain(word);
    expect(new ResticRetryError(RETRY)).toMatchObject({ kind: 'other', detail: '', exitCode: null, line: RETRY });
  });

  it('without opts repositoryConfig and repositoryId are unchanged', async () => {
    for (const [name, read] of reads) {
      // The same arguments and answer as before.
      const ok = retrying();
      const done = read(ok.client);
      printThenEnd(ok.child, [RETRY, RETRY_2], 0, CONFIG);
      const answer = await done;
      expect(name === 'repositoryId' ? answer : (answer as { id: string }).id, name).toBe(ID64);
      expect(ok.spawned.args).toEqual(['cat', 'config', '--json', '--no-lock', '--repo=s3:https://s3.example.test/backup/unraid-backup']);
      expect(ok.child.kills).toEqual([]);
      // restic's own end with its lines in the detail.
      const bad = retrying();
      const failed = read(bad.client).catch((e: unknown) => e);
      printThenEnd(bad.child, [RETRY, 'Fatal: unable to open config file: Stat: The specified key does not exist.'], 10);
      const error = await failed;
      expect(error).not.toBeInstanceOf(ResticRetryError);
      expect(error).toMatchObject({ name: 'ResticError', command: 'cat config', exitCode: 10 });
      expect((error as ResticError).detail).toContain(RETRY);
      // The caller's abort is cancelled, as before.
      const aborted = retrying();
      const controller = new AbortController();
      const cancelled = read(aborted.client, controller.signal).catch((e: unknown) => e);
      process.nextTick(() => {
        aborted.child.stderr!.write(`${RETRY}\n`);
        controller.abort();
      });
      expect(await cancelled).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
      expect(aborted.child.kills).toEqual(['SIGTERM']);
    }
  });

  it("the caller's abort wins over endAtRetry", async () => {
    // Aborted before the retry line: the line is not asked, the end is the caller's.
    const first = retrying();
    const asked: string[] = [];
    const controller = new AbortController();
    const failed = first.client.repositoryConfig(target, controller.signal, { endAtRetry: (line) => { asked.push(line); return true; } })
      .catch((e: unknown) => e);
    process.nextTick(() => {
      controller.abort();
      first.child.stderr!.write(`${RETRY}\n`);
    });
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'cancelled' });
    expect(asked).toEqual([]);

    // Aborted while restic is being ended for its retry: still the caller's end, by its reason.
    const second = recording();
    const limit = new AbortController();
    const ended = second.client.repositoryId(target, limit.signal, { endAtRetry: () => true }).catch((e: unknown) => e);
    process.nextTick(() => second.child.stderr!.write(`${RETRY}\n`));
    await vi.waitFor(() => expect(second.child.kills).toEqual(['SIGTERM']));
    limit.abort(new TimeLimitError(30_000));
    second.child.stdout!.end();
    second.child.stderr!.end();
    second.child.emit('close', null, 'SIGTERM');
    const error = await ended;
    expect(error).not.toBeInstanceOf(ResticRetryError);
    expect(error).toMatchObject({ name: 'ResticError', kind: 'timed_out', limitMs: 30_000 });

    // Already aborted: restic does not start.
    const third = recording();
    const gone = new AbortController();
    gone.abort();
    await expect(third.client.repositoryConfig(target, gone.signal, { endAtRetry: () => true })).rejects.toMatchObject({ kind: 'cancelled' });
    expect(third.spawned.count).toBe(0);
  });
});

describe('the calls of stage 7 with a stand-in process', () => {
  const TMP_DIR = '/config/cache/check';
  const checkRequest = { subset: 7, withCache: false, tmpDir: TMP_DIR };
  const SUMMARY_OK = '{"message_type":"summary","num_errors":0,"broken_packs":null,"suggest_repair_index":false,"suggest_prune":false}';
  const SUMMARY_DAMAGED = `{"message_type":"summary","num_errors":2,"broken_packs":["${ID}"],"suggest_repair_index":false,"suggest_prune":false}`;
  const BACKUP_SUMMARY = `{"message_type":"summary","files_new":1,"total_files_processed":1,"total_bytes_processed":20,"total_duration":0.8,"snapshot_id":"${ID}"}`;

  /** Each call with one wrong argument; none may start restic. */
  const refused: [string, (client: ResticClient) => Promise<unknown>][] = [
    ['saveAppSettings: empty content', (c) => c.saveAppSettings(repo, { content: '', host: 'unraid' })],
    ['saveAppSettings: content not a string', (c) => c.saveAppSettings(repo, { content: 5 as unknown as string, host: 'unraid' })],
    ['saveAppSettings: host with a space', (c) => c.saveAppSettings(repo, { content: '{}', host: 'mein server' })],
    ['saveAppSettings: host empty', (c) => c.saveAppSettings(repo, { content: '{}', host: '' })],
    ['saveAppSettings: host as an option', (c) => c.saveAppSettings(repo, { content: '{}', host: '--tag=kind-folder' })],
    ['readAppSettings: short id', (c) => c.readAppSettings(repo, 'abc', { maxBytes: 1000, silenceMs: 1000 })],
    ['readAppSettings: id in capitals', (c) => c.readAppSettings(repo, 'C'.repeat(64), { maxBytes: 1000, silenceMs: 1000 })],
    ['readAppSettings: latest', (c) => c.readAppSettings(repo, 'latest', { maxBytes: 1000, silenceMs: 1000 })],
    ['readAppSettings: maxBytes 0', (c) => c.readAppSettings(repo, ID, { maxBytes: 0, silenceMs: 1000 })],
    ['readAppSettings: maxBytes 1.5', (c) => c.readAppSettings(repo, ID, { maxBytes: 1.5, silenceMs: 1000 })],
    ['readAppSettings: silenceMs 0', (c) => c.readAppSettings(repo, ID, { maxBytes: 1000, silenceMs: 0 })],
    ['forgetAppSettings: keepLast 0', (c) => c.forgetAppSettings(repo, 0)],
    ['forgetAppSettings: keepLast 1001', (c) => c.forgetAppSettings(repo, 1001)],
    ['forgetAppSettings: keepLast 2.5', (c) => c.forgetAppSettings(repo, 2.5)],
    ['forgetAppSettings: keepLast NaN', (c) => c.forgetAppSettings(repo, Number.NaN)],
    ['check: subset 0', (c) => c.check(repo, { ...checkRequest, subset: 0 })],
    ['check: subset 101', (c) => c.check(repo, { ...checkRequest, subset: 101 })],
    ['check: subset 1.5', (c) => c.check(repo, { ...checkRequest, subset: 1.5 })],
    ['check: limitDownloadKib 0', (c) => c.check(repo, { ...checkRequest, limitDownloadKib: 0 })],
    ['check: limitDownloadKib -16', (c) => c.check(repo, { ...checkRequest, limitDownloadKib: -16 })],
    ['check: limitDownloadKib 1.5', (c) => c.check(repo, { ...checkRequest, limitDownloadKib: 1.5 })],
    ['check: tmpDir relative', (c) => c.check(repo, { ...checkRequest, tmpDir: 'cache/check' })],
    ['check: tmpDir empty', (c) => c.check(repo, { ...checkRequest, tmpDir: '' })],
    ['check: withCache not a boolean', (c) => c.check(repo, { ...checkRequest, withCache: 'ja' as unknown as boolean })],
  ];

  it('each new call refuses its wrong arguments before the start', async () => {
    for (const [name, call] of refused) {
      const { client, starts } = recordingStarts();
      await expect(call(client), name).rejects.toBeInstanceOf(TypeError);
      expect(starts, name).toEqual([]);
    }
    // The right arguments do start it (the stand-in ends with exit code 1).
    const { client, starts } = recordingStarts();
    await client.saveAppSettings(repo, { content: '{}', host: 'unraid' }).catch(() => {});
    await client.readAppSettings(repo, ID, { maxBytes: 1, silenceMs: 1000 }).catch(() => {});
    await client.forgetAppSettings(repo, 1000).catch(() => {});
    await client.check(repo, { subset: 100, withCache: true, limitDownloadKib: 1, tmpDir: TMP_DIR }).catch(() => {});
    expect(starts.map((s) => s.args[0])).toEqual(['backup', 'dump', 'forget', 'check']);
  });

  it('TMPDIR is set only for check', async () => {
    const { client, starts } = recordingStarts();
    const all: [string, () => Promise<unknown>][] = [
      ['version', () => client.version()],
      ['init', () => client.init(repo)],
      ['repositoryId', () => client.repositoryId(repo)],
      ['addKey', () => client.addKey(repo, '/neu')],
      ['backup', () => client.backup(repo, { paths: ['/quelle'], excludes: [], tags, host: 'h' })],
      ['snapshots', () => client.snapshots(repo)],
      ['usedBytes', () => client.usedBytes(repo)],
      ['stateSize', () => client.stateSize(repo, ID)],
      ['forget', () => client.forget(repo, { tags, keep })],
      ['forgetAll', () => client.forgetAll(repo, tags)],
      ['unlock', () => client.unlock(repo)],
      ['prune', () => client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 })],
      ['listStates', () => client.listStates(repo, ['kind-folder'])],
      ['listDir', () => client.listDir(repo, ID, DOCS, 10)],
      ['walkTree', () => client.walkTree(repo, ID, DOCS, () => true)],
      ['restorePreview', () => client.restorePreview(repo, ID, DOCS, [], DOCS, () => {})],
      ['restore', () => client.restore(repo, ID, DOCS, [], DOCS, 'never', restoreOpts)],
      ['dump', () => client.dump(repo, ID, `${DOCS}/a.txt`, 1000).done],
      ['copy', () => client.copy(repo, { location: '/quelle-ziel', passwordFile: '/pq' }, [ID])],
      ['saveAppSettings', () => client.saveAppSettings(repo, { content: '{}', host: 'unraid' })],
      ['appSettingsStates', () => client.appSettingsStates(repo)],
      ['readAppSettings', () => client.readAppSettings(repo, ID, { maxBytes: 1000, silenceMs: 1000 })],
      ['forgetAppSettings', () => client.forgetAppSettings(repo, 30)],
    ];
    for (const [, call] of all) await call().catch(() => {});
    expect(starts).toHaveLength(all.length);
    for (const [i, [name]] of all.entries()) {
      expect(Object.keys(starts[i]!.env), name).not.toContain('TMPDIR');
      expect(starts[i]!.env.RESTIC_CACHE_DIR, name).toBe('cache');
    }

    // check: TMPDIR always; the first part of a round (without --with-cache) also gets its fresh cache there, since
    // restic puts the temporary cache of check below RESTIC_CACHE_DIR whenever that is set (U5, proven in check.int).
    await client.check(repo, { subset: 3, withCache: false, tmpDir: TMP_DIR }).catch(() => {});
    await client.check(repo, { subset: 4, withCache: true, tmpDir: TMP_DIR }).catch(() => {});
    const [fresh, cached] = starts.slice(all.length);
    expect(fresh!.env).toMatchObject({ TMPDIR: TMP_DIR, RESTIC_CACHE_DIR: TMP_DIR, RESTIC_PASSWORD_FILE: repo.passwordFile });
    expect(cached!.env).toMatchObject({ TMPDIR: TMP_DIR, RESTIC_CACHE_DIR: 'cache', RESTIC_PASSWORD_FILE: repo.passwordFile });
    // TMPDIR does not stay behind for the next call.
    await client.snapshots(repo).catch(() => {});
    expect(Object.keys(starts.at(-1)!.env)).not.toContain('TMPDIR');
  });

  it('builds the arguments of the new calls as the plan names them', async () => {
    const { client, starts } = recordingStarts();
    await client.saveAppSettings(repo, { content: '{"a":1}', host: 'unraid' }).catch(() => {});
    await client.appSettingsStates(repo).catch(() => {});
    await client.readAppSettings(repo, ID, { maxBytes: 1000, silenceMs: 1000 }).catch(() => {});
    await client.forgetAppSettings(repo, 30).catch(() => {});
    await client.check(repo, { subset: 1, withCache: false, tmpDir: TMP_DIR }).catch(() => {});
    await client.check(repo, { subset: 100, withCache: true, limitDownloadKib: 2441, tmpDir: TMP_DIR }).catch(() => {});
    await client.check({ ...repo, limitUploadKib: 100 }, { subset: 2, withCache: true, tmpDir: TMP_DIR }).catch(() => {});
    expect(starts.map((s) => s.args)).toEqual([
      ['backup', '--json', '--repo=/ziel', '--stdin', '--stdin-filename=einstellungen.json', '--host=unraid', '--tag=kind-app', '--tag=format-1'],
      ['snapshots', '--json', '--no-lock', '--repo=/ziel', '--tag=kind-app'],
      ['dump', '--no-lock', '--repo=/ziel', ID, '--', '/einstellungen.json'],
      ['forget', '--json', '--repo=/ziel', '--tag=kind-app', '--keep-last=30', '--group-by='],
      ['check', '--json', '--repo=/ziel', '--read-data-subset=1/100'],
      ['check', '--json', '--repo=/ziel', '--read-data-subset=100/100', '--with-cache', '--limit-download=2441'],
      ['check', '--json', '--repo=/ziel', '--limit-upload=100', '--read-data-subset=2/100', '--with-cache'],
    ]);
    expect(APP_SETTINGS_FILE).toBe('einstellungen.json');
    expect(APP_SETTINGS_TAGS).toEqual(['kind-app', 'format-1']);
  });

  it('saveAppSettings writes the document to stdin only and returns the id of the state', async () => {
    const { client, child, spawned, lines } = recording();
    const content = '{"geheim":"test-schluessel-abc"}';
    let written = '';
    child.stdin!.on('data', (chunk: Buffer) => {
      written += chunk.toString('utf8');
    });
    const ended = new Promise<void>((resolve) => child.stdin!.on('finish', resolve));
    const saved = client.saveAppSettings(repo, { content, host: 'unraid' });
    await ended;
    finish(child, `${BACKUP_SUMMARY}\n`);
    expect(await saved).toEqual({ snapshotId: ID });
    expect(written).toBe(content);
    expect(spawned.args.join(' ')).not.toContain('test-schluessel-abc');
    expect(lines.join('\n')).not.toContain('test-schluessel-abc');
  });

  it('saveAppSettings fails on an exit code other than 0, also with a summary (3: incomplete)', async () => {
    const { client, child } = recording();
    const saved = client.saveAppSettings(repo, { content: '{}', host: 'unraid' }).catch((e: unknown) => e);
    process.nextTick(() => {
      child.stdout!.write(`${BACKUP_SUMMARY}\n`);
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', 3, null);
    });
    expect(await saved).toMatchObject({ name: 'ResticError', command: 'backup', exitCode: 3 });
  });

  it('readAppSettings over maxBytes ends restic and throws AppSettingsTooLargeError', async () => {
    const { client, child } = recording();
    const read = client.readAppSettings(repo, ID, { maxBytes: 10, silenceMs: 60_000 }).catch((e: unknown) => e);
    process.nextTick(() => child.stdout!.write('0123456789A'));
    await vi.waitFor(() => expect(child.kills).toEqual(['SIGTERM']));
    child.stdout!.end();
    child.stderr!.end();
    child.emit('close', null, 'SIGTERM');
    const error = await read;
    expect(error).toBeInstanceOf(AppSettingsTooLargeError);
    expect((error as Error).message).not.toContain('0123456789');
  });

  it('readAppSettings gives the text up to maxBytes, and a failed dump as a ResticError', async () => {
    const good = recording();
    const read = good.client.readAppSettings(repo, ID, { maxBytes: 12, silenceMs: 60_000 });
    finish(good.child, '{"ä":"ö"}');
    expect(await read).toBe('{"ä":"ö"}');

    const bad = recording();
    const failed = bad.client.readAppSettings(repo, ID, { maxBytes: 12, silenceMs: 60_000 }).catch((e: unknown) => e);
    process.nextTick(() => {
      bad.child.stderr!.write('Fatal: cannot dump file: path "/einstellungen.json" not found in snapshot\n');
      bad.child.stdout!.end();
      bad.child.stderr!.end();
      bad.child.emit('close', 1, null);
    });
    expect(await failed).toMatchObject({ name: 'ResticError', command: 'dump', kind: 'other', exitCode: 1 });
  });

  const CONTAINS_ERRORS = '{"message_type":"exit_error","code":1,"message":"Fatal: repository contains errors"}';
  /** Ends the stand-in like restic 0.20.0: the summary on stdout, the exit_error line last on stderr. */
  const endCheck = (child: Fake, stdout: string, code: number | null, stderr: string, signal: NodeJS.Signals | null = null): void => {
    process.nextTick(() => {
      if (stdout !== '') child.stdout!.write(`${stdout}\n`);
      if (stderr !== '') child.stderr!.write(`${stderr}\n`);
      child.stdout!.end();
      child.stderr!.end();
      child.emit('close', code, signal);
    });
  };

  it('check: a finding is exit 1 with „repository contains errors"; 0 is ok; anything else a ResticError', async () => {
    const damaged = recording();
    const found = damaged.client.check(repo, checkRequest);
    endCheck(damaged.child, SUMMARY_DAMAGED, 1, CONTAINS_ERRORS);
    expect(await found).toEqual({ ok: false, summary: { numErrors: 2, brokenPacks: [ID], suggestRepairIndex: false, suggestPrune: false } });

    const healthy = recording();
    const ok = healthy.client.check(repo, checkRequest);
    endCheck(healthy.child, SUMMARY_OK, 0, '');
    expect(await ok).toEqual({ ok: true });

    const noSummary = recording();
    const failed = noSummary.client.check(repo, checkRequest).catch((e: unknown) => e);
    endCheck(noSummary.child, '', 1, CONTAINS_ERRORS);
    expect(await failed).toMatchObject({ name: 'ResticError', command: 'check', kind: 'other', exitCode: 1 });

    const locked = recording();
    const refusedLock = locked.client.check(repo, checkRequest).catch((e: unknown) => e);
    endCheck(locked.child, '', 11, '');
    expect(await refusedLock).toMatchObject({ name: 'ResticError', command: 'check', kind: 'locked' });

    const limited = recording();
    const signal = limitSignal(50);
    const timedOut = limited.client.check(repo, checkRequest, signal).catch((e: unknown) => e);
    await vi.waitFor(() => expect(limited.child.kills).toEqual(['SIGTERM']));
    endCheck(limited.child, '', null, '', 'SIGTERM');
    expect(await timedOut).toMatchObject({ name: 'ResticError', command: 'check', kind: 'timed_out', limitMs: 50 });
  });

  it('check: a failure with a summary of num_errors 1 is a ResticError by its kind, never a finding (review A2, Important 1)', async () => {
    // restic 0.20.0 prints the summary after every check and counts any error as one (recorded on 10.12.2026).
    const ONE = '{"message_type":"summary","num_errors":1,"broken_packs":null,"suggest_repair_index":false,"suggest_prune":false}';
    const cases: [number | null, NodeJS.Signals | null, string, string][] = [
      [10, null, '{"message_type":"exit_error","code":10,"message":"Fatal: repository does not exist: unable to open config file"}', 'repo_missing'],
      [11, null, '{"message_type":"exit_error","code":11,"message":"unable to create lock in backend: repository is already locked"}', 'locked'],
      [12, null, '{"message_type":"exit_error","code":12,"message":"Fatal: wrong password or no key found"}', 'wrong_password'],
      [130, null, '', 'cancelled'],
      [null, 'SIGTERM', '', 'killed'],
      // Exit 1 without restic's words of a damage: a connection, rclone or a read that failed.
      [1, null, '{"message_type":"exit_error","code":1,"message":"Fatal: unable to open repository: connection refused"}', 'other'],
      [1, null, '', 'other'],
    ];
    for (const [code, closeSignal, stderr, kind] of cases) {
      const { client, child } = recording();
      const checked = client.check(repo, checkRequest).catch((e: unknown) => e);
      endCheck(child, ONE, code, stderr, closeSignal);
      const error = await checked;
      expect(error, String(code)).toMatchObject({ name: 'ResticError', command: 'check', kind, exitCode: code });
    }
  });

  it('check: an aborted call is its ResticError first, even with a summary and the words of a damage', async () => {
    // The time limit: restic is ended with SIGTERM and may still print its summary (it cancels its context).
    const limited = recording();
    const timedOut = limited.client.check(repo, checkRequest, limitSignal(50)).catch((e: unknown) => e);
    await vi.waitFor(() => expect(limited.child.kills).toEqual(['SIGTERM']));
    endCheck(limited.child, SUMMARY_DAMAGED, 1, CONTAINS_ERRORS);
    expect(await timedOut).toMatchObject({ name: 'ResticError', command: 'check', kind: 'timed_out', limitMs: 50 });

    // A cancel (or a job that asks for room) the same way.
    const cancelled = recording();
    const controller = new AbortController();
    const stopped = cancelled.client.check(repo, checkRequest, controller.signal).catch((e: unknown) => e);
    controller.abort();
    await vi.waitFor(() => expect(cancelled.child.kills).toEqual(['SIGTERM']));
    endCheck(cancelled.child, SUMMARY_DAMAGED, 1, CONTAINS_ERRORS);
    expect(await stopped).toMatchObject({ name: 'ResticError', command: 'check', kind: 'cancelled' });
  });
});

// A first upload asks for one line per finished file (BackupRequest.countAdded): the sum of what they added to the
// target goes with every progress, and the lines themselves, which carry paths, stay out of everything that is kept.
describe('backup with countAdded and a stand-in process', () => {
  const request = { paths: ['/mnt/user/Fotos'], excludes: [], tags: ['kind-folder', 'item-1'], host: 'h' };
  const status = (done: number): string =>
    `${JSON.stringify({ message_type: 'status', percent_done: done / 1000, total_files: 3, total_bytes: 1000, bytes_done: done, files_done: 1 })}\n`;
  const file = (inRepo: number, meta = 0): string => `${JSON.stringify({
    message_type: 'verbose_status', action: 'new', item: '/mnt/user/Fotos/geheim.jpg', data_size: inRepo * 2, data_size_in_repo: inRepo,
    metadata_size: meta * 2, metadata_size_in_repo: meta, total_files: 0,
  })}\n`;
  const summary = `${JSON.stringify({
    message_type: 'summary', snapshot_id: 'a'.repeat(64), data_added: 500, total_bytes_processed: 1000, total_files_processed: 3, total_duration: 1,
  })}\n`;

  it('passes --verbose=2 once, right after --json, and reports the sum of what the finished files added', async () => {
    const r = recording();
    const seen: BackupProgress[] = [];
    const done = r.client.backup(repo, { ...request, countAdded: true }, (p) => seen.push(p));
    finish(r.child, status(100) + file(40, 2) + file(60) + status(600) + file(7, 1) + status(1000) + summary);
    await done;
    expect(r.spawned.args.slice(0, 3)).toEqual(['backup', '--json', '--verbose=2']);
    expect(r.spawned.args.filter((arg) => arg.startsWith('--verbose'))).toEqual(['--verbose=2']);
    // The last one is the call's own, at its end: it keeps the sum.
    expect(seen.map((p) => [p.bytesDone, p.addedBytes])).toEqual([[100, 0], [600, 102], [1000, 110], [1000, 110]]);
  });

  it('without it restic is asked as before, and the progress carries no such number', async () => {
    for (const countAdded of [undefined, false]) {
      const r = recording();
      const seen: BackupProgress[] = [];
      const done = r.client.backup(repo, { ...request, ...(countAdded === undefined ? {} : { countAdded }) }, (p) => seen.push(p));
      // A line of a file restic was not asked for counts as nothing.
      finish(r.child, status(100) + file(40) + status(1000) + summary);
      await done;
      expect(r.spawned.args.some((arg) => arg.startsWith('--verbose'))).toBe(false);
      expect(seen).toHaveLength(3);
      for (const p of seen) expect(Object.keys(p).sort()).toEqual(['bytesDone', 'filesDone', 'percent', 'totalBytes']);
    }
  });

  it('keeps the lines of the files out of the detail of an error: what restic said stays, no path enters', async () => {
    const r = recording();
    const failed = r.client.backup(repo, { ...request, countAdded: true }).catch((e: unknown) => e);
    process.nextTick(() => {
      r.child.stderr!.write('Fatal: unable to save snapshot: etwas ging schief\n');
      // More lines of files than the detail holds.
      r.child.stdout!.write(file(5).repeat(40));
      r.child.stdout!.end();
      r.child.stderr!.end();
      r.child.emit('close', 1, null);
    });
    const error = (await failed) as { name: string; detail: string };
    expect(error.name).toBe('ResticError');
    expect(error.detail).toContain('unable to save snapshot');
    expect(error.detail).not.toContain('geheim');
    expect(error.detail).not.toContain('verbose_status');
  });

  it('a line of a file is no progress for the watchdog: a backup in which only files end still stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const r = recording();
    const failed = r.client.backup(repo, { ...request, countAdded: true }, undefined, undefined, 1000).catch((e: unknown) => e);
    r.child.stdout!.write(status(100));
    await vi.advanceTimersByTimeAsync(600);
    r.child.stdout!.write(file(5));
    await vi.advanceTimersByTimeAsync(600);
    expect(r.child.kills).toEqual(['SIGTERM']);
    r.child.stdout!.end();
    r.child.stderr!.end();
    r.child.emit('close', null, 'SIGTERM');
    expect(await failed).toMatchObject({ name: 'ResticError', kind: 'stalled' });
  });
});
