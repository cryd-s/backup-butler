import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { openBrowser } from './browser.ts';

const URL = 'http://127.0.0.1:49152/?k=abc_DEF-123';

function fakeSpawn(): { spawnProcess: typeof spawn; calls: unknown[][]; child: EventEmitter & { unref: () => void } } {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const calls: unknown[][] = [];
  const spawnProcess = ((...args: unknown[]) => {
    calls.push(args);
    return child;
  }) as unknown as typeof spawn;
  return { spawnProcess, calls, child };
}

describe('openBrowser', () => {
  it('opens the address with the system\'s own opener', () => {
    for (const [platform, opener] of [['win32', 'explorer.exe'], ['darwin', 'open'], ['linux', 'xdg-open'], ['freebsd', 'xdg-open']] as const) {
      const { spawnProcess, calls, child } = fakeSpawn();
      // Without SystemRoot: explorer.exe by its name (the next test takes its absolute path).
      openBrowser(URL, platform, spawnProcess, {}, () => false);
      expect(calls, platform).toHaveLength(1);
      const [command, args, options] = calls[0] as [string, string[], Record<string, unknown>];
      expect(command, platform).toBe(opener);
      expect(args, platform).toEqual([URL]);
      expect(options, platform).toMatchObject({ detached: true, stdio: 'ignore' });
      expect(options.shell ?? false, platform).toBe(false);
      expect(child.unref, platform).toHaveBeenCalledTimes(1);
    }
  });

  it('starts the explorer.exe of Windows by its absolute path when it is there', () => {
    const exists = vi.fn((file: string) => file === 'C:\\Windows\\explorer.exe');
    const opener = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): unknown => {
      const { spawnProcess, calls } = fakeSpawn();
      openBrowser(URL, platform, spawnProcess, env, exists);
      expect(calls[0]![1]).toEqual([URL]);
      return calls[0]![0];
    };
    expect(opener({ SystemRoot: 'C:\\Windows' }, 'win32')).toBe('C:\\Windows\\explorer.exe');
    expect(opener({ SYSTEMROOT: 'C:\\Windows' }, 'win32')).toBe('C:\\Windows\\explorer.exe');
    expect(opener({ SystemRoot: 'D:\\Win' }, 'win32')).toBe('explorer.exe');
    expect(opener({ SystemRoot: 'Windows' }, 'win32')).toBe('explorer.exe');
    expect(opener({}, 'win32')).toBe('explorer.exe');
    exists.mockClear();
    expect(opener({ SystemRoot: 'C:\\Windows' }, 'darwin')).toBe('open');
    expect(opener({ SystemRoot: 'C:\\Windows' }, 'linux')).toBe('xdg-open');
    expect(exists).not.toHaveBeenCalled();
  });

  it('changes nothing when the opener fails', () => {
    const throwing = (() => {
      throw new Error('spawn EACCES');
    }) as unknown as typeof spawn;
    expect(() => openBrowser(URL, 'linux', throwing)).not.toThrow();

    const { spawnProcess, child } = fakeSpawn();
    openBrowser(URL, 'linux', spawnProcess);
    // An opener that is missing reports it as an event of the child; nobody else listens, so it must not throw.
    expect(() => child.emit('error', new Error('spawn xdg-open ENOENT'))).not.toThrow();
  });
});
