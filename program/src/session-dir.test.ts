import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pidAlive, removeLeftovers, SESSION_PREFIX, SessionDir } from './session-dir.ts';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-session-test-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

/** A session folder as a program with `pid` left it behind, with a secret in it. */
function leftover(pid: number, suffix = 'abcd1234'): string {
  const session = SessionDir.create(base, pid, () => suffix);
  session.writeSecret('0123456789abcdef', 'password', 'geheim');
  return path.basename(session.path);
}

describe('SessionDir', () => {
  it('removes its secret files on quit and on the next start', () => {
    const session = SessionDir.create(base, process.pid);
    expect(path.dirname(session.path)).toBe(base);
    expect(path.basename(session.path)).toMatch(new RegExp(`^${SESSION_PREFIX}${process.pid}-[0-9a-f]{8}$`));
    expect(fs.readFileSync(path.join(session.path, 'pid'), 'utf8')).toMatch(new RegExp(`^${process.pid}\\n\\d{4}-\\d\\d-\\d\\dT[0-9:.]+Z\\n[0-9.]+\\n$`));
    const password = session.writeSecret('0123456789abcdef', 'password', 'geheim');
    const conf = session.writeSecret('0123456789abcdef', 'rclone.conf', '[ziel]\n');
    expect(password).toBe(path.join(session.path, '0123456789abcdef', 'password'));
    expect(fs.readFileSync(password, 'utf8')).toBe('geheim');
    expect(fs.readFileSync(conf, 'utf8')).toBe('[ziel]\n');
    session.removeSync();
    expect(fs.existsSync(session.path)).toBe(false);
    // Twice does no harm.
    session.removeSync();

    // The next start: a program that ended without cleaning up (pid 999999, no longer alive) left its folder.
    const dead = leftover(999_999);
    const own = SessionDir.create(base, process.pid);
    const result = removeLeftovers(base, own.path, () => false);
    expect(result).toEqual({ removed: [dead], notRemoved: [] });
    expect(fs.existsSync(path.join(base, dead))).toBe(false);
    expect(fs.existsSync(path.join(own.path, 'pid'))).toBe(true);
    own.removeSync();
  });

  it('keeps the folder of a program that still runs', () => {
    const running = leftover(4242);
    const own = SessionDir.create(base, process.pid);
    const asked: number[] = [];
    const result = removeLeftovers(base, own.path, (pid) => {
      asked.push(pid);
      return true;
    });
    expect(result).toEqual({ removed: [], notRemoved: [] });
    expect(asked).toEqual([4242]);
    expect(fs.existsSync(path.join(base, running, '0123456789abcdef', 'password'))).toBe(true);
    own.removeSync();
  });

  describe('a folder of a program from before the system was started anew', () => {
    // The system's uptime decides, never the wall clock: a session that recorded more uptime than the system has now
    // began before the system was started anew.
    const at = (iso: string) => () => Date.parse(iso);
    const uptime = (seconds: number) => () => seconds;

    it('records the pid, when the session began and the uptime of the system then', () => {
      const session = SessionDir.create(base, 4242, () => 'zeit0000', at('2026-12-01T12:30:00.000Z'), uptime(3600.5));
      expect(fs.readFileSync(path.join(session.path, 'pid'), 'utf8')).toBe('4242\n2026-12-01T12:30:00.000Z\n3600.5\n');
      session.removeSync();
    });

    it('removes a session that recorded more uptime than the system has now, although its pid lives', () => {
      const old = SessionDir.create(base, 4242, () => 'alt00000', at('2026-12-01T12:30:00.000Z'), uptime(7200));
      old.writeSecret('0123456789abcdef', 'password', 'geheim');
      const own = SessionDir.create(base, process.pid);
      const asked: number[] = [];
      const result = removeLeftovers(base, own.path, (pid) => {
        asked.push(pid);
        return true;
      }, uptime(60));
      expect(result).toEqual({ removed: [path.basename(old.path)], notRemoved: [] });
      expect(fs.existsSync(old.path)).toBe(false);
      expect(asked).toEqual([]);
      own.removeSync();
    });

    it('keeps a session with a living pid while the uptime only grew, whatever the wall clock it recorded', () => {
      const past = SessionDir.create(base, 4242, () => 'frueh000', at('1990-01-01T00:00:00.000Z'), uptime(100));
      const future = SessionDir.create(base, 4343, () => 'spaet000', at('2090-01-01T00:00:00.000Z'), uptime(100));
      const same = SessionDir.create(base, 4444, () => 'gleich00', at('2026-12-01T12:30:00.000Z'), uptime(3600));
      const own = SessionDir.create(base, process.pid);
      const asked: number[] = [];
      const result = removeLeftovers(base, own.path, (pid) => {
        asked.push(pid);
        return true;
      }, uptime(3600));
      expect(result).toEqual({ removed: [], notRemoved: [] });
      expect(asked.sort()).toEqual([4242, 4343, 4444]);
      for (const kept of [past, future, same]) expect(fs.existsSync(path.join(kept.path, 'pid'))).toBe(true);
      own.removeSync();
    });

    it('handles a pid file of an older format (the pid alone, or with a time only) by its pid alone', () => {
      const running = leftover(4242, 'altfmt00');
      const dead = leftover(4343, 'altfmt11');
      const timed = leftover(4545, 'altfmt22');
      fs.writeFileSync(path.join(base, running, 'pid'), '4242');
      fs.writeFileSync(path.join(base, dead, 'pid'), '4343');
      fs.writeFileSync(path.join(base, timed, 'pid'), '4545\n2026-12-01T12:30:00.000Z\n');
      const own = SessionDir.create(base, process.pid);
      // The uptime now is smaller than any a session could have recorded: still only the pid decides.
      const result = removeLeftovers(base, own.path, (pid) => pid === 4242 || pid === 4545, uptime(0));
      expect(result).toEqual({ removed: [dead], notRemoved: [] });
      expect(fs.existsSync(path.join(base, running, '0123456789abcdef', 'password'))).toBe(true);
      expect(fs.existsSync(path.join(base, timed, '0123456789abcdef', 'password'))).toBe(true);
      own.removeSync();
    });

    it('handles a folder without a readable pid file by its pid alone', () => {
      const running = leftover(4242, 'ohnepid0');
      fs.rmSync(path.join(base, running, 'pid'));
      fs.mkdirSync(path.join(base, running, 'pid'));
      const own = SessionDir.create(base, process.pid);
      expect(removeLeftovers(base, own.path, () => true, uptime(0))).toEqual({ removed: [], notRemoved: [] });
      expect(fs.existsSync(path.join(base, running))).toBe(true);
      own.removeSync();
    });
  });

  it('refuses a session folder that exists', () => {
    const taken = path.join(base, `${SESSION_PREFIX}${process.pid}-fest`);
    fs.mkdirSync(taken);
    expect(() => SessionDir.create(base, process.pid, () => 'fest')).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(fs.readdirSync(taken)).toEqual([]);
  });

  it('touches nothing but session folders and never its own', () => {
    fs.mkdirSync(path.join(base, 'ub-wiederherstellen-andere-art'));
    fs.mkdirSync(path.join(base, 'fremder-ordner-1-abcd'));
    fs.writeFileSync(path.join(base, `${SESSION_PREFIX}1-datei`), 'x');
    const own = SessionDir.create(base, 1);
    const result = removeLeftovers(base, own.path, () => false);
    expect(result).toEqual({ removed: [], notRemoved: [] });
    expect(fs.readdirSync(base).sort()).toEqual(
      ['fremder-ordner-1-abcd', 'ub-wiederherstellen-1-datei', 'ub-wiederherstellen-andere-art', path.basename(own.path)].sort(),
    );
    own.removeSync();
  });

  it('never throws, not even for a missing base folder', () => {
    expect(removeLeftovers(path.join(base, 'fehlt'), path.join(base, 'fehlt', 'x'), () => false)).toEqual({ removed: [], notRemoved: [] });
  });

  it('refuses a target id that is no plain name', () => {
    const session = SessionDir.create(base, process.pid);
    expect(() => session.writeSecret('../draussen', 'password', 'geheim')).toThrow(TypeError);
    expect(() => session.dropTarget('..')).toThrow(TypeError);
    expect(fs.readdirSync(base)).toEqual([path.basename(session.path)]);
    session.removeSync();
  });

  it('drops the files of one target and keeps the others', () => {
    const session = SessionDir.create(base, process.pid);
    session.writeSecret('aaaaaaaaaaaaaaaa', 'password', 'eins');
    const other = session.writeSecret('bbbbbbbbbbbbbbbb', 'password', 'zwei');
    session.dropTarget('aaaaaaaaaaaaaaaa');
    expect(fs.existsSync(path.join(session.path, 'aaaaaaaaaaaaaaaa'))).toBe(false);
    expect(fs.readFileSync(other, 'utf8')).toBe('zwei');
    session.dropTarget('aaaaaaaaaaaaaaaa');
    session.removeSync();
  });
});

describe.skipIf(process.platform === 'win32')('session folders of other users (Windows hat keine uid)', () => {
  it('leaves folders of other users alone and says which it could not remove', () => {
    const strange = leftover(999_998, 'fremd000');
    const own = SessionDir.create(base, process.pid);
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stats = realLstat(file, options) as fs.Stats;
      if (path.basename(String(file)) !== strange) return stats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as fs.Stats, stats, { uid: process.getuid!() + 1 });
    }) as typeof fs.lstatSync);
    let result: ReturnType<typeof removeLeftovers> | undefined;
    expect(() => {
      result = removeLeftovers(base, own.path, () => false);
    }).not.toThrow();
    expect(result).toEqual({ removed: [], notRemoved: [strange] });
    expect(fs.existsSync(path.join(base, strange, '0123456789abcdef', 'password'))).toBe(true);
    own.removeSync();
  });
});

describe.skipIf(process.platform === 'win32')('rights of the session folder (Windows kennt keine Rechte-Bits)', () => {
  it('makes the folder and its files for the owner only', () => {
    const session = SessionDir.create(base, process.pid);
    const file = session.writeSecret('0123456789abcdef', 'known_hosts', 'x\n');
    expect(fs.statSync(session.path).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(session.path, 'pid')).mode & 0o777).toBe(0o600);
    session.removeSync();
  });
});

describe('pidAlive', () => {
  it('tells a running process from a gone one', () => {
    expect(pidAlive(process.pid)).toBe(true);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    expect(pidAlive(999_999)).toBe(false);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    expect(pidAlive(1)).toBe(true);
  });
});
