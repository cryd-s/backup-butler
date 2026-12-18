import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ResticRetryError, type RepoAccess, type ResticClient } from './client.ts';
import { READ_ONLY_METHODS, ReadOnlyRestic, readOnlyRcloneOptions } from './read-only.ts';

// Drives the facade with a stand-in for the child process that records every argument list.

const ID = 'c'.repeat(64);
const DOCS = '/mnt/user/Dokumente';
const repo: RepoAccess = { location: '/ziel', passwordFile: '/pw' };
const opts = { silenceMs: 1000, verifyMs: (): number => 5000 };

/** What restic prints for the call, by command, so that every method ends well. */
function outputFor(args: string[]): string {
  const command = args.find((arg) => !arg.startsWith('--'));
  if (command === 'version') {
    return `${JSON.stringify({ message_type: 'version', version: '0.20.0', go_version: 'go1', go_os: 'linux', go_arch: 'amd64' })}\n`;
  }
  if (command === 'cat') return `${JSON.stringify({ version: 2, id: 'a'.repeat(64), chunker_polynomial: '3da3358b4dc173' })}\n`;
  if (command === 'snapshots') return '[]';
  if (command === 'restore') {
    return `${JSON.stringify({ message_type: 'summary', files_restored: 0, files_skipped: 0, bytes_restored: 0, bytes_skipped: 0 })}\n`;
  }
  return '';
}

function recording(): { restic: ReadOnlyRestic; starts: string[][] } {
  const starts: string[][] = [];
  const spawnProcess = ((_bin: string, args: string[]) => {
    starts.push(args);
    const child = Object.assign(new EventEmitter(), {
      pid: 4242, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    process.nextTick(() => {
      child.stdout.write(outputFor(args));
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0, null));
    });
    return child;
  }) as unknown as typeof spawn;
  return { restic: new ReadOnlyRestic({ binary: 'restic', cacheDir: 'cache', spawnProcess }), starts };
}

// Compile-time pin: the facade has the signatures of the client's reading methods (restore too: its signature is the same).
export type ReadOnlyIsAClientSubset = ReadOnlyRestic extends Pick<ResticClient, 'listStates' | 'listDir' | 'walkTree' | 'dump' | 'dumpZip' | 'dumpTar' | 'restore'>
  ? true
  : never;
const subset: ReadOnlyIsAClientSubset = true;

const FORBIDDEN = /^(backup|forget|prune|unlock|init|key|check|copy|rewrite|tag|repair|migrate|recover)$|^--delete|^--overwrite=if-changed$/;

describe('ReadOnlyRestic with a stand-in process', () => {
  it('has the signatures of the client for its reading methods', () => {
    expect(subset).toBe(true);
  });

  it('offers only read methods, each with --no-lock', async () => {
    const own = Object.getOwnPropertyNames(ReadOnlyRestic.prototype).filter((n) => n !== 'constructor').sort();
    expect(own).toEqual([...READ_ONLY_METHODS].sort());
    expect(READ_ONLY_METHODS).toContain('walkState');
    const { restic, starts } = recording();
    await restic.version();
    await restic.repositoryId(repo);
    await restic.listStates(repo, ['kind-folder']);
    await restic.listDir(repo, ID, DOCS, 10);
    await restic.walkTree(repo, ID, DOCS, () => true);
    await restic.walkState(repo, ID, () => true);
    await restic.restore(repo, ID, DOCS, [], '/tmp/ziel', 'never', opts);
    await restic.dump(repo, ID, `${DOCS}/a.txt`, 1000).done;
    await restic.dumpZip(repo, ID, DOCS, '/Verträge', 1000).done;
    await restic.dumpTar(repo, ID, DOCS, '/Verträge', 1000).done;
    expect(starts.map((args) => (args[0] === 'cat' ? 'cat config' : args[0]))).toEqual([
      'version', 'cat config', 'snapshots', 'ls', 'ls', 'ls', 'restore', 'dump', 'dump', 'dump',
    ]);
    for (const args of starts.slice(1)) {
      expect(args, args[0]).toContain('--no-lock');
      expect(args.filter((arg) => FORBIDDEN.test(arg)), args[0]).toEqual([]);
    }
    const restore = starts[6]!;
    expect(restore).toContain('--overwrite=never');
    expect(restore).toContain('--verify');
  });

  it('lists a whole state with ls --recursive, no lock and no path after the id', async () => {
    const { restic, starts } = recording();
    expect(await restic.walkState(repo, ID, () => true)).toEqual({ stopped: false });
    expect(starts).toHaveLength(1);
    const args = starts[0]!;
    expect(args[0]).toBe('ls');
    expect(args).toContain('--recursive');
    expect(args).toContain('--no-lock');
    expect(args.at(-1)).toBe(ID);
  });

  it('refuses any overwrite but never', async () => {
    const { restic, starts } = recording();
    await expect(restic.restore(repo, ID, DOCS, [], '/tmp/ziel', 'if-changed', opts)).rejects.toBeInstanceOf(TypeError);
    await expect(restic.restore(repo, ID, DOCS, [], '/tmp/ziel', 'always' as never, opts)).rejects.toBeInstanceOf(TypeError);
    expect(starts).toEqual([]);
  });

  it('repositoryId passes opts on', async () => {
    // A restic that retries `cat config` and goes on until it is ended (Probe P1).
    const retry = 'Stat(<config/>) returned error, retrying after 1.2s: Stat: The Access Key Id you provided does not exist in our records.';
    const starts: string[][] = [];
    const kills: string[] = [];
    const spawnProcess = ((_bin: string, args: string[]) => {
      starts.push(args);
      const child = Object.assign(new EventEmitter(), {
        pid: 4242, stdout: new PassThrough(), stderr: new PassThrough(),
        kill: (signal: string = 'SIGTERM') => {
          kills.push(signal);
          process.nextTick(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit('close', null, signal);
          });
          return true;
        },
      });
      process.nextTick(() => child.stderr.write(`${retry}\n`));
      return child;
    }) as unknown as typeof spawn;
    const restic = new ReadOnlyRestic({ binary: 'restic', cacheDir: 'cache', spawnProcess });
    const asked: string[] = [];
    const error = await restic.repositoryId(repo, undefined, { endAtRetry: (line) => { asked.push(line); return true; } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResticRetryError);
    expect((error as ResticRetryError).line).toBe(retry);
    expect(asked).toEqual([retry]);
    expect(kills).toEqual(['SIGTERM']);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toContain('--no-lock');
  });

  it('gives rclone only serve restic with --append-only and two connections', () => {
    expect(readOnlyRcloneOptions()).toEqual([
      'rclone.program=rclone', 'rclone.args=serve restic --stdio --append-only', 'rclone.connections=2',
    ]);
  });

  it("refuses a target whose rclone options are not the program's", async () => {
    const { restic, starts } = recording();
    const appOptions = ['rclone.program=/x/rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'];
    const wrong: RepoAccess[] = [
      { location: 'rclone:ziel:x', passwordFile: '/pw', options: appOptions },
      { location: 'rclone:ziel:x', passwordFile: '/pw' },
      { location: '/ziel', passwordFile: '/pw', options: appOptions },
      { location: 'rclone:ziel:x', passwordFile: '/pw', options: [...readOnlyRcloneOptions(), 'rclone.extra=1'] },
      { location: 'rclone:ziel:x', passwordFile: '/pw', options: readOnlyRcloneOptions().slice(0, 2) },
    ];
    for (const target of wrong) {
      const calls: Array<() => unknown> = [
        () => restic.repositoryId(target), () => restic.listStates(target, []), () => restic.listDir(target, ID, DOCS, 5),
        () => restic.walkTree(target, ID, DOCS, () => true), () => restic.walkState(target, ID, () => true),
        () => restic.restore(target, ID, DOCS, [], '/tmp/ziel', 'never', opts),
        () => restic.dump(target, ID, `${DOCS}/a`, 1000), () => restic.dumpZip(target, ID, DOCS, '/a', 1000),
        () => restic.dumpTar(target, ID, DOCS, '/a', 1000),
      ];
      for (const call of calls) {
        let error: unknown;
        try {
          await call();
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).not.toContain('/x/rclone');
      }
    }
    expect(starts).toEqual([]);
    // The program's own options pass.
    await restic.repositoryId({ location: 'rclone:ziel:x', passwordFile: '/pw', options: readOnlyRcloneOptions() });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toContain('--option=rclone.args=serve restic --stdio --append-only');
  });
});
