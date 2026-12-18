import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKIP_MARKER } from '../../fs/paths.ts';
import { makeApp, post, signedIn, type TestApp } from '../../http/test-helpers.ts';
import { TimeLimitError } from '../../limits.ts';
import { ResticError } from '../../restic/client.ts';
import type { Target } from '../../store/targets.ts';
import type { CheckCall, KindContext } from '../kind-handler.ts';
import { TargetError } from '../service.ts';
import { usbHandler } from './usb.ts';

// The USB-Platte without a disk (Spec, part 4, section 2 and 6): the input, the refusals of a place that is no mounted
// disk under /mnt/disks, and the check: the five ways the disk is missing give usb_missing with nothing written, any
// other failure at a target that is there is not reachable (red).

const TMPFS = 0x01021994;
const EXT4 = 0xef53;
const REPO_ID = 'a'.repeat(64);
const CALL: CheckCall = { name: 'check', refuse: false };
const MISSING = { reachable: false, freeBytes: null, totalBytes: null, problem: 'usb_missing' };
const UNREACHABLE = { reachable: false, freeBytes: null, totalBytes: null };

describe('usbHandler.parse', () => {
  it('is offered, as a kind of its own', () => {
    expect(usbHandler).toMatchObject({ kind: 'usb', offered: true });
  });

  it('takes the name, trimmed, and the folder; a cleaned input passes again unchanged', () => {
    const input = usbHandler.parse({ kind: 'usb', name: '  USB-Platte  ', location: '/mnt/disks/usb/backup' });
    expect(input).toEqual({ kind: 'usb', name: 'USB-Platte', location: '/mnt/disks/usb/backup' });
    expect(usbHandler.parse(input)).toEqual(input);
  });

  it.each([
    ['no name', { location: '/mnt/disks/usb/backup' }, 'name'],
    ['an empty name', { name: '   ', location: '/mnt/disks/usb/backup' }, 'name'],
    ['a name of 41 characters', { name: 'x'.repeat(41), location: '/mnt/disks/usb/backup' }, 'name'],
    ['no folder', { name: 'USB-Platte' }, 'location'],
    ['a folder that is no text', { name: 'USB-Platte', location: 5 }, 'location'],
    ['an empty folder', { name: 'USB-Platte', location: '' }, 'location'],
    ['a folder longer than PATH_MAX', { name: 'USB-Platte', location: `/mnt/disks/${'x'.repeat(4096)}` }, 'location'],
  ])('refuses %s at its field', (_what, body, field) => {
    expect(() => usbHandler.parse({ kind: 'usb', ...body })).toThrow(new TargetError('invalid_input', field as 'name'));
  });

  it('refuses a body that is no object at the name', () => {
    expect(() => usbHandler.parse(null)).toThrow(TargetError);
  });

  it('has no "Verbindung testen"', () => {
    expect(usbHandler.test).toBeUndefined();
  });
});

describe('usbHandler: where it is', () => {
  const target = { name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', repoId: REPO_ID } as Target;

  it('is its folder, in the list and in the emergency file', () => {
    expect(usbHandler.place(target)).toBe('/mnt/disks/usb/backup');
    expect(usbHandler.emergency(target)).toEqual({
      file: { name: 'USB-Platte', kind: 'usb', repoId: REPO_ID, path: '/mnt/disks/usb/backup' },
      page: { name: 'USB-Platte', kind: 'usb', path: '/mnt/disks/usb/backup' },
    });
  });
});

describe('usbHandler.check', () => {
  let tmp: string;
  let place: string;
  let target: Target;
  let fileSystem: number;
  const repositoryId = vi.fn<(repo: unknown, signal?: AbortSignal) => Promise<string>>();
  const notOnDisk = vi.fn(async (_dir: string) => fileSystem === TMPFS);

  /** What check uses of the service: restic's id, the file system, the backup password file. */
  function ctx(staged = false): KindContext {
    return {
      staged,
      restic: { repositoryId },
      secrets: { backupPasswordFile: () => path.join(tmp, 'backup-password') },
      notOnDisk,
      untilAborted: <T>(start: () => Promise<T>, signal: AbortSignal) =>
        new Promise<T>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          start().then(resolve, reject);
        }),
    } as unknown as KindContext;
  }

  /** Everything in the tmp folder, as relative paths: what a check left behind. */
  function everything(): string[] {
    return (fs.readdirSync(tmp, { recursive: true }) as string[]).map((entry) => entry.split(path.sep).join('/')).sort();
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-usb-'));
    place = path.join(tmp, 'disks', 'usb', 'backup');
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, 'config'), 'x');
    target = { id: 't1', name: 'USB-Platte', kind: 'usb', location: place, repoId: REPO_ID } as Target;
    fileSystem = EXT4;
    repositoryId.mockReset();
    repositoryId.mockResolvedValue(REPO_ID);
    notOnDisk.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const check = (signal = new AbortController().signal, call = CALL) => usbHandler.check(target, signal, call, ctx());

  it('finds the disk with the stored target: reachable with its space, and only then its marker', async () => {
    const health = await check();
    expect(health).toMatchObject({ reachable: true });
    expect(health.freeBytes).toBeGreaterThan(0);
    expect(health.problem).toBeUndefined();
    expect(fs.existsSync(path.join(place, SKIP_MARKER))).toBe(true);
    expect(repositoryId).toHaveBeenCalledWith({ location: place, passwordFile: path.join(tmp, 'backup-password') }, expect.any(AbortSignal));
  });

  it('writes no marker for the service of a connect (stage 7, Minor 1 of the review): reachable, and the folder as it was', async () => {
    const before = everything();
    const health = await usbHandler.check(target, new AbortController().signal, CALL, ctx(true));
    expect(health).toMatchObject({ reachable: true });
    expect(everything()).toEqual(before);
    expect(fs.existsSync(path.join(place, SKIP_MARKER))).toBe(false);
  });

  describe('the five ways the disk is missing, each without a write', () => {
    it('the folder is not there (the disk is not mounted), and no folder is made', async () => {
      fs.rmSync(path.join(tmp, 'disks', 'usb'), { recursive: true });
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
      expect(repositoryId).not.toHaveBeenCalled();
    });

    it('the folder lies in memory (an empty mount point under /mnt/disks)', async () => {
      fileSystem = TMPFS;
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
      expect(notOnDisk).toHaveBeenCalledWith(place);
      expect(repositoryId).not.toHaveBeenCalled();
    });

    it('the folder holds no file config', async () => {
      fs.rmSync(path.join(place, 'config'));
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
      expect(repositoryId).not.toHaveBeenCalled();
    });

    it('restic finds no target there', async () => {
      repositoryId.mockRejectedValue(new ResticError('cat config', 'repo_missing', 10, 'Fatal: repository does not exist'));
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
    });

    it('the target there is another one: another disk under the same name', async () => {
      repositoryId.mockResolvedValue('b'.repeat(64));
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
    });

    it('a file where the folder should be', async () => {
      fs.rmSync(place, { recursive: true });
      fs.writeFileSync(place, 'keine Platte');
      expect(await check()).toEqual(MISSING);
    });
  });

  describe('a disk pulled without unmounting it: the mount stays behind and answers with an error, as missing', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** A file access that fails as a dead mount answers. */
    const dead = (code: string) => Object.assign(new Error(`${code}: dead mount, stat '${place}'`), { code, syscall: 'stat' });

    it.each(['EIO', 'ENOTCONN', 'ENODEV', 'ENXIO', 'ESTALE'])('%s at the folder is missing, and nothing is written', async (code) => {
      vi.spyOn(fsp, 'stat').mockRejectedValue(dead(code));
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
      expect(fs.existsSync(path.join(place, SKIP_MARKER))).toBe(false);
      expect(repositoryId).not.toHaveBeenCalled();
    });

    it('also when the file system or the file config answers so', async () => {
      notOnDisk.mockRejectedValueOnce(dead('EIO'));
      expect(await check()).toEqual(MISSING);
      const stat = fsp.stat.bind(fsp);
      vi.spyOn(fsp, 'stat').mockImplementation(((file: string, options: unknown) =>
        file === path.join(place, 'config') ? Promise.reject(dead('ENOTCONN')) : stat(file, options as never)) as typeof fsp.stat);
      const before = everything();
      expect(await check()).toEqual(MISSING);
      expect(everything()).toEqual(before);
      expect(repositoryId).not.toHaveBeenCalled();
    });

    it('a folder it may not read stays not reachable, red', async () => {
      vi.spyOn(fsp, 'stat').mockRejectedValue(dead('EACCES'));
      expect(await check()).toEqual(UNREACHABLE);
      expect(repositoryId).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['locked', 11],
    ['wrong_password', 12],
    ['other', 1],
    ['timed_out', null],
  ] as const)('a target that is there and fails in restic (%s) is not reachable, red, and gets no marker', async (kind, code) => {
    repositoryId.mockRejectedValue(new ResticError('cat config', kind, code, 'Fatal: etwas'));
    expect(await check()).toEqual(UNREACHABLE);
    expect(fs.existsSync(path.join(place, SKIP_MARKER))).toBe(false);
  });

  it('throws when its limit strikes while restic hangs, and writes nothing', async () => {
    repositoryId.mockReturnValue(new Promise<string>(() => {}));
    const limit = new AbortController();
    const checking = check(limit.signal);
    limit.abort(new TimeLimitError(5));
    await expect(checking).rejects.toBeInstanceOf(TimeLimitError);
    expect(fs.existsSync(path.join(place, SKIP_MARKER))).toBe(false);
  });

  it('begins nothing when its limit struck before', async () => {
    const limit = new AbortController();
    limit.abort(new TimeLimitError(5));
    await expect(check(limit.signal)).rejects.toBeInstanceOf(TimeLimitError);
    expect(repositoryId).not.toHaveBeenCalled();
  });
});

describe('POST /api/targets with a USB-Platte, refused before restic', () => {
  const BACKUP_PASSWORD = 'mein-backup-passwort';
  let t: TestApp;
  let app: FastifyInstance;
  let cookie: string;
  let fileSystem: (dir: string) => number;

  async function open(withPassword = true): Promise<void> {
    t = makeApp({ fileSystemType: async (dir) => fileSystem(dir) });
    app = t.app;
    cookie = await signedIn(app);
    if (withPassword) {
      expect((await post(app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
    }
  }

  const add = (location: string) => post(app, '/api/targets', { kind: 'usb', name: 'USB-Platte', location }, cookie);

  beforeEach(() => {
    fileSystem = () => EXT4;
  });

  afterEach(async () => {
    await t.close();
  });

  it('needs the backup password first', async () => {
    await open(false);
    const res = await add(path.join(t.dataRoot, 'user'));
    expect(res.json()).toEqual({ error: { code: 'backup_password_required' } });
  });

  it.each([
    ['a share outside /mnt/disks', ['user', 'backup']],
    ['/mnt/disks itself', ['disks']],
  ])('refuses %s with usb_not_on_disk at the folder', async (_what, parts) => {
    await open();
    const place = path.join(t.dataRoot, ...parts);
    fs.mkdirSync(place, { recursive: true });
    const res = await add(place);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'usb_not_on_disk', field: 'location' } });
    expect(t.targets.list()).toEqual([]);
    expect(fs.readdirSync(place)).toEqual([]);
  });

  it('refuses a folder under /mnt/disks that is memory: no disk is mounted there', async () => {
    await open();
    const place = path.join(t.dataRoot, 'disks', 'usb', 'backup');
    fs.mkdirSync(place, { recursive: true });
    fileSystem = (dir) => (dir.startsWith(path.join(t.dataRoot, 'disks')) ? TMPFS : EXT4);
    const res = await add(place);
    expect(res.json()).toEqual({ error: { code: 'usb_not_on_disk', field: 'location' } });
    expect(fs.readdirSync(place)).toEqual([]);
    expect(t.targets.list()).toEqual([]);
  });

  it('refuses a folder under /mnt/disks that is, by its real path, elsewhere', async () => {
    await open();
    const elsewhere = path.join(t.dataRoot, 'user', 'backup');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.join(t.dataRoot, 'disks'), { recursive: true });
    const link = path.join(t.dataRoot, 'disks', 'usb');
    // A junction needs no rights of its own under Windows; elsewhere it is a link.
    fs.symlinkSync(elsewhere, link, 'junction');
    const res = await add(link);
    expect(res.json()).toEqual({ error: { code: 'usb_not_on_disk', field: 'location' } });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('answers a folder under /mnt/disks that is not there as a local folder does', async () => {
    await open();
    const res = await add(path.join(t.dataRoot, 'disks', 'usb', 'fehlt'));
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
  });
});
