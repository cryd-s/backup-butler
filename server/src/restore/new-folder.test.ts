import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { limitSignal, TimeLimitError } from '../limits.ts';
import { NEW_FOLDER_TRIES } from './caps.ts';
import { makeRestoreFolder, NewFolderExhaustedError } from './new-folder.ts';

const STATE_TIME = '2026-11-28T03:12:40+01:00';
const BASE = 'Dokumente (Stand 2026-11-28 03-12)';
/** O_DIRECTORY and O_NOFOLLOW are there (Linux, macOS): owner and rights can be taken over through the handle. */
const handleFlags = fs.constants.O_DIRECTORY !== undefined && fs.constants.O_NOFOLLOW !== undefined;

let tmp: string;
let parent: string;
let savedZone: string | undefined;
/** Held calls; afterEach lets them go. */
let releases: (() => void)[];

beforeEach(() => {
  savedZone = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-new-folder-'));
  parent = path.join(tmp, 'Wiederhergestellt');
  fs.mkdirSync(parent);
  releases = [];
});
afterEach(async () => {
  for (const release of releases) release();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedZone === undefined) delete process.env.TZ;
  else process.env.TZ = savedZone;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const free = (): AbortSignal => new AbortController().signal;

describe('makeRestoreFolder', () => {
  it('takes the next number up to 99 and fails after the 99th', async () => {
    const first = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    expect(first).toMatchObject({ path: path.join(parent, BASE), name: BASE });
    expect(fs.readdirSync(first.path)).toEqual([]);
    // Something lands in the first one; the second run must not touch it.
    fs.writeFileSync(path.join(first.path, 'brief.txt'), 'bleibt');

    const second = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    expect(second).toMatchObject({ path: path.join(parent, `${BASE} 2`), name: `${BASE} 2` });
    expect(fs.readdirSync(second.path)).toEqual([]);
    expect(fs.readdirSync(first.path)).toEqual(['brief.txt']);
    expect(fs.readFileSync(path.join(first.path, 'brief.txt'), 'utf8')).toBe('bleibt');

    // A file with the next name counts as taken as well.
    fs.writeFileSync(path.join(parent, `${BASE} 3`), 'x');
    for (let n = 4; n <= NEW_FOLDER_TRIES; n++) fs.mkdirSync(path.join(parent, `${BASE} ${n}`));
    const before = fs.readdirSync(parent).sort();
    expect(before).toHaveLength(NEW_FOLDER_TRIES);

    await expect(makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free())).rejects.toBeInstanceOf(NewFolderExhaustedError);
    expect(fs.readdirSync(parent).sort()).toEqual(before);
    expect(fs.readdirSync(first.path)).toEqual(['brief.txt']);
  });

  it('passes on an error of mkdir that is not a taken name', async () => {
    await expect(makeRestoreFolder(path.join(tmp, 'fehlt'), 'Dokumente', STATE_TIME, free())).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(makeRestoreFolder(parent, 'a/b', STATE_TIME, free())).rejects.toBeInstanceOf(TypeError);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('sets owner and rights of the new folder through its handle, never by path', async () => {
    // The test sets the parent's rights before the spies watch: only calls of makeRestoreFolder count.
    if (handleFlags) fs.chmodSync(parent, 0o750);
    const byPath = [vi.spyOn(fsp, 'chmod'), vi.spyOn(fsp, 'chown'), vi.spyOn(fsp, 'lchown'), vi.spyOn(fs, 'chmodSync'), vi.spyOn(fs, 'chownSync')];

    const made = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    for (const spy of byPath) expect(spy).not.toHaveBeenCalled();
    if (handleFlags) {
      // Linux in CI, as a user that is not root (`runner`): the parent belongs to that user, so fchown to its uid and
      // gid is allowed. Root and another owner: the smoke test, task 9.
      const parentStat = fs.statSync(parent);
      expect(parentStat.uid).toBe(process.getuid!());
      expect(made.ownerCopied).toBe(true);
      const madeStat = fs.statSync(made.path);
      expect(madeStat.mode & 0o7777).toBe(0o750);
      expect([madeStat.uid, madeStat.gid]).toEqual([parentStat.uid, parentStat.gid]);
    } else {
      // Windows: the flags are missing, the step is left out.
      expect(made.ownerCopied).toBe(false);
      expect(fs.statSync(made.path).isDirectory()).toBe(true);
    }
  });

  it.skipIf(!handleFlags)('opens the new folder with O_DIRECTORY and O_NOFOLLOW and reports a failed take-over without throwing', async () => {
    const open = vi.spyOn(fsp, 'open');
    const made = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
    expect(open).toHaveBeenCalledWith(made.path, O_RDONLY | O_DIRECTORY! | O_NOFOLLOW!);

    open.mockRejectedValueOnce(Object.assign(new Error('ELOOP'), { code: 'ELOOP' }));
    const second = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    expect(second).toMatchObject({ name: `${BASE} 2`, ownerCopied: false });
  });

  it.skipIf(!handleFlags)('does not set the rights when setting the owner failed', async () => {
    const realOpen = fsp.open.bind(fsp);
    const seen: { chown?: MockInstance; chmod?: MockInstance } = {};
    vi.spyOn(fsp, 'open').mockImplementationOnce((async (file: string, flags: number) => {
      const handle = await realOpen(file, flags);
      seen.chown = vi.spyOn(handle, 'chown').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
      seen.chmod = vi.spyOn(handle, 'chmod');
      return handle;
    }) as never);
    fs.chmodSync(parent, 0o755);

    const made = await makeRestoreFolder(parent, 'Dokumente', STATE_TIME, free());
    expect(made.ownerCopied).toBe(false);
    expect(seen.chown).toHaveBeenCalledTimes(1);
    expect(seen.chmod).toBeDefined();
    expect(seen.chmod).not.toHaveBeenCalled();
    // It keeps the rights mkdir gave it: for its maker alone.
    expect(fs.statSync(made.path).mode & 0o777).toBe(0o700);
  });

  it('gives up when the disk does not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const held = Promise.withResolvers<void>();
    releases.push(() => held.resolve());
    const mkdir = vi.spyOn(fsp, 'mkdir').mockImplementation(async () => {
      await held.promise;
      return undefined;
    });
    const signal = limitSignal(1000);

    const made = makeRestoreFolder(parent, 'Dokumente', STATE_TIME, signal).then(
      (folder) => ({ folder }),
      (err: unknown) => ({ err }),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(mkdir).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await made;
    expect(outcome).not.toHaveProperty('folder');
    expect((outcome as { err: unknown }).err).toBeInstanceOf(TimeLimitError);
    expect((outcome as { err: TimeLimitError }).err.limitMs).toBe(1000);

    // The answer that comes late changes nothing: no further try, nothing reported.
    held.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(parent)).toEqual([]);
  });
});
