import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunStep, StepCode, StepLevel } from '../api-types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { LIMITS, testLimits } from '../limits.ts';
import { MAX_INCLUDES, ResticError, type RepoAccess, type ResticClient, type RestoreOutcome } from '../restic/client.ts';
import { RESTORE_PATHS_MAX } from './caps.ts';
import type { RestorePlaces } from './destination.ts';
import { makeRestoreFolder } from './new-folder.ts';
import { newFolderName } from './paths.ts';
import { restoreJob, type NarrowSkip, type RestoreJobDeps, type RestoreJobTarget, type RestoreRequest } from './restore-job.ts';

// The real folder maker, watched: a test can see what it was asked.
vi.mock('./new-folder.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./new-folder.ts')>();
  return { ...actual, makeRestoreFolder: vi.fn(actual.makeRestoreFolder) };
});

const ID = 'f'.repeat(64);
const ROOT = '/mnt/user/Dokumente';
const TIME = '2026-11-30T08:15:00.000Z';
const TARGET: RestoreJobTarget = { id: 't1', name: 'Lokale Platte', kind: 'local' };

/** O_DIRECTORY and O_NOFOLLOW are there (Linux, macOS): owner and rights could be taken over through the handle. */
const HANDLE_FLAGS = fs.constants.O_DIRECTORY !== undefined && fs.constants.O_NOFOLLOW !== undefined;

interface Recorded { level: StepLevel; code: StepCode; data: RunStep['data']; detail: string | null }
type Progress = { percent: number | null; doneBytes: number; totalBytes: number };

const done = (patch: Partial<RestoreOutcome> = {}): RestoreOutcome => ({ restored: 1, kept: 0, bytes: 5, failed: [], failedCount: 0, ...patch });

describe('restoreJob', () => {
  let tmp: string;
  let parent: string;
  let steps: Recorded[];
  let progress: Progress[];
  let lines: string[];
  let controller: AbortController;
  let restore: Mock<ResticClient['restore']>;
  let listDir: Mock<ResticClient['listDir']>;
  let walkTree: Mock<ResticClient['walkTree']>;
  let check: Mock<RestoreJobDeps['check']>;
  let places: RestorePlaces;

  const repo = (): RepoAccess => ({ location: path.join(tmp, 'ziel'), passwordFile: path.join(tmp, 'pw') });
  const codes = (): StepCode[] => steps.map((step) => step.code);
  const stepOf = (code: StepCode): Recorded | undefined => steps.find((step) => step.code === code);
  /** The new folder a first restore of `name` makes in the parent. */
  const firstFolder = (name = 'Dokumente'): string => path.join(parent, newFolderName(name, TIME, 1));

  function deps(patch: Partial<RestoreJobDeps> = {}): RestoreJobDeps {
    return {
      target: TARGET, access: () => repo(), check, restic: { restore, listDir, walkTree }, places, limits: LIMITS,
      record: {
        step: (level, code, data, detail) => steps.push({ level, code, data, detail }),
        progress: (p) => progress.push(p),
        log: (line) => lines.push(line),
      },
      stopped: () => false, now: () => new Date(TIME), ...patch,
    };
  }

  function request(patch: Partial<RestoreRequest> = {}): RestoreRequest {
    return {
      targetId: TARGET.id, itemId: 'i1', itemName: 'Dokumente', stateId: ID, stateTime: TIME, treeRoot: ROOT, paths: ['/a.txt'],
      to: { kind: 'folder', parent }, ...patch,
    };
  }

  /** narrow answering `answer`, and what the parent held when it was asked. */
  function narrowing(answer: Awaited<ReturnType<NonNullable<RestoreJobDeps['narrow']>>>) {
    const seen: string[][] = [];
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>(async () => {
      seen.push(fs.readdirSync(parent));
      return answer;
    });
    return { narrow, seen };
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-job-')));
    parent = path.join(tmp, 'Ziel');
    fs.mkdirSync(parent);
    steps = [];
    progress = [];
    lines = [];
    controller = new AbortController();
    restore = vi.fn<ResticClient['restore']>(async () => done());
    listDir = vi.fn<ResticClient['listDir']>(async () => ({ found: true, entries: [], truncated: false }));
    walkTree = vi.fn<ResticClient['walkTree']>(async () => ({ stopped: false }));
    check = vi.fn<RestoreJobDeps['check']>(async () => ({ reachable: true }));
    places = {
      original: async () => {
        throw new Error('not for a new folder');
      },
      folderParent: async (where) => where,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(makeRestoreFolder).mockClear();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it('restores into a new folder through the job alone, with the steps of a run', async () => {
    expect(await restoreJob(deps(), request(), controller.signal)).toBe('ok');
    const made = firstFolder();
    expect(codes()).toEqual(['restore_started', 'restore_done']);
    expect(stepOf('restore_started')).toMatchObject({
      level: 'info', data: { targetName: 'Lokale Platte', stateTime: TIME, destination: parent, mode: 'new_folder', count: 1, whole: 0 },
      detail: null,
    });
    expect(stepOf('restore_done')).toMatchObject({ level: 'info', data: { files: 1, skipped: 0, destination: made } });
    expect(fs.statSync(made).isDirectory()).toBe(true);
    expect(restore).toHaveBeenCalledTimes(1);
    const [given, id, root, includes, where, overwrite, opts, signal] = restore.mock.calls[0]!;
    expect([given, id, root, includes, where, overwrite, signal]).toEqual([repo(), ID, ROOT, ['/a.txt'], made, 'never', controller.signal]);
    expect(opts).not.toHaveProperty('excludes');
    expect(check).toHaveBeenCalledWith(controller.signal);
  });

  it('names the new folder by the language of the app at the time of the restore (R9)', async () => {
    let language: 'de' | 'en' = 'en';
    const withLanguage = deps({ language: () => language });
    expect(await restoreJob(withLanguage, request(), controller.signal)).toBe('ok');
    const english = path.join(parent, newFolderName('Dokumente', TIME, 1, 'en'));
    expect(restore.mock.calls[0]![4]).toBe(english);
    expect(english).toContain('(version ');
    expect(fs.statSync(english).isDirectory()).toBe(true);
    // Asked again for every restore: the next one in German.
    language = 'de';
    expect(await restoreJob(withLanguage, request(), controller.signal)).toBe('ok');
    expect(restore.mock.calls[1]![4]).toBe(firstFolder());
  });

  it('passes --sparse to restic only when the request asks for it', async () => {
    await restoreJob(deps(), request({ sparse: true }), controller.signal);
    expect(restore.mock.calls[0]![6]).toMatchObject({ sparse: true });
    restore.mockClear();
    await restoreJob(deps(), request(), controller.signal);
    expect(restore.mock.calls[0]![6]).not.toHaveProperty('sparse');
  });

  it('leaves out what narrow names before the folder is made and ends as a warning', async () => {
    const { narrow, seen } = narrowing({ paths: ['/a.txt'], excludes: [], skipped: [{ path: '/b.txt', why: 'case' }] });
    expect(await restoreJob(deps({ narrow }), request({ paths: ['/a.txt', '/b.txt'] }), controller.signal)).toBe('warning');
    expect(narrow).toHaveBeenCalledTimes(1);
    expect(narrow.mock.calls[0]![0]).toEqual(['/a.txt', '/b.txt']);
    // After the check of the target, before the folder is made.
    expect(check.mock.invocationCallOrder[0]!).toBeLessThan(narrow.mock.invocationCallOrder[0]!);
    expect(seen).toEqual([[]]);
    expect(codes()).toEqual(['restore_started', 'restore_path_skipped', 'restore_done']);
    expect(stepOf('restore_path_skipped')).toEqual({ level: 'warning', code: 'restore_path_skipped', data: { path: '/b.txt', why: 'case' }, detail: null });
    expect(restore.mock.calls[0]![3]).toEqual(['/a.txt']);
    expect(restore.mock.calls[0]![4]).toBe(firstFolder());
  });

  it('passes the excludes of narrow to restic for the whole folder', async () => {
    const skipped: NarrowSkip[] = [{ path: '/Bilder/foto.jpg', why: 'name', type: 'file' }];
    const { narrow } = narrowing({ paths: [], excludes: ['/Bilder/foto.jpg'], skipped });
    expect(await restoreJob(deps({ narrow }), request({ paths: [] }), controller.signal)).toBe('warning');
    expect(narrow.mock.calls[0]![0]).toEqual([]);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0]![3]).toEqual([]);
    expect(restore.mock.calls[0]![6]).toMatchObject({ excludes: ['/Bilder/foto.jpg'] });
    expect(stepOf('restore_path_skipped')!.data).toEqual({ path: '/Bilder/foto.jpg', why: 'name', type: 'file' });
  });

  it('makes no folder when narrow leaves nothing', async () => {
    const { narrow } = narrowing({ paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_many', first: '/a:b.txt' }] });
    expect(await restoreJob(deps({ narrow }), request({ paths: [] }), controller.signal)).toBe('warning');
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(makeRestoreFolder).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(codes()).toEqual(['restore_started', 'restore_path_skipped']);
    expect(stepOf('restore_path_skipped')!.data).toEqual({ path: '/', why: 'too_many', first: '/a:b.txt' });
  });

  it('checks paths against the bound the client refuses by, after the folder is made', () => {
    // narrow and the job keep at most RESTORE_PATHS_MAX paths; the client refuses more than MAX_INCLUDES only once the
    // new folder exists. The two are one number.
    expect(MAX_INCLUDES).toBe(RESTORE_PATHS_MAX);
  });

  it('makes no folder when narrow finds the folder too large to check, and names it', async () => {
    const { narrow } = narrowing({ paths: 'nothing', excludes: [], skipped: [{ path: '/', why: 'too_large' }] });
    expect(await restoreJob(deps({ narrow }), request({ paths: [] }), controller.signal)).toBe('warning');
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
    expect(codes()).toEqual(['restore_started', 'restore_path_skipped']);
    expect(stepOf('restore_path_skipped')!.data).toEqual({ path: '/', why: 'too_large' });
  });

  it('names the rest of the skipped paths in one step with their reason', async () => {
    const skipped: NarrowSkip[] = Array.from({ length: 25 }, (_, i) => ({ path: `/d${String(i).padStart(2, '0')}`, why: i < 20 ? 'case' : 'name' }));
    const { narrow } = narrowing({ paths: ['/a.txt'], excludes: [], skipped });
    expect(await restoreJob(deps({ narrow }), request(), controller.signal)).toBe('warning');
    const written = steps.filter((step) => step.code === 'restore_path_skipped');
    expect(written).toHaveLength(21);
    expect(written.slice(0, 20).map((step) => step.data)).toEqual(skipped.slice(0, 20).map(({ path: where, why }) => ({ path: where, why })));
    expect(written.every((step) => step.level === 'warning')).toBe(true);
    expect(written.at(-1)!.data).toEqual({ count: 5, why: 'name' });
    expect(stepOf('restore_done')).toBeDefined();
  });

  it('makes the folder without copying owner and rights when told, and writes no warning', async () => {
    // With a copy the new folder would get these rights (Linux, macOS).
    if (HANDLE_FLAGS) fs.chmodSync(parent, 0o750);
    expect(await restoreJob(deps({ copyOwner: false }), request(), controller.signal)).toBe('ok');
    expect(codes()).not.toContain('restore_owner_not_set');
    expect(vi.mocked(makeRestoreFolder).mock.calls[0]!.slice(0, 2)).toEqual([parent, 'Dokumente']);
    expect(vi.mocked(makeRestoreFolder).mock.calls[0]![4]).toBe(false);
    const made = firstFolder();
    expect(restore.mock.calls[0]![4]).toBe(made);
    // The rights mkdir gave it, for its maker alone: nothing taken over.
    if (HANDLE_FLAGS) expect(fs.statSync(made).mode & 0o777).toBe(0o700);

    // The app: the copy is asked for.
    vi.mocked(makeRestoreFolder).mockClear();
    await restoreJob(deps(), request(), controller.signal);
    expect(vi.mocked(makeRestoreFolder).mock.calls[0]![4]).toBe(true);
  });

  it('names the new folder after folderName when it is given', async () => {
    expect(await restoreJob(deps(), request({ folderName: 'Fotos_ 2024' }), controller.signal)).toBe('ok');
    const made = firstFolder('Fotos_ 2024');
    expect(fs.readdirSync(parent)).toEqual([path.basename(made)]);
    expect(restore.mock.calls[0]![4]).toBe(made);
    expect(stepOf('restore_done')!.data).toMatchObject({ destination: made });
  });

  it('marks the limit of the place check with place', async () => {
    const limits = testLimits({ of: (call, kind) => (call === 'folderCheck' ? 1000 : LIMITS.of(call, kind)) });
    const never: RestorePlaces = { ...places, folderParent: () => new Promise<never>(() => {}) };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let result: string | null = null;
    const running = restoreJob(deps({ limits, places: never }), request(), controller.signal).then((end) => {
      result = end;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    vi.useRealTimers();
    expect(result).toBe('error');
    expect(stepOf('restore_failed')).toEqual({
      level: 'error', code: 'restore_failed', data: { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte', place: 1 }, detail: null,
    });
    expect(lines).toContain('Zeitgrenze: Pr\u00fcfung des Orts eines Zur\u00fcckholens nach 1 s aufgegeben');
    expect(restore).not.toHaveBeenCalled();
  });

  it('logs the name of an error outside the steps', async () => {
    const access = (): RepoAccess => {
      throw new TypeError('kaputt');
    };
    expect(await restoreJob(deps({ access }), request(), controller.signal)).toBe('error');
    expect(lines).toEqual(['Zur\u00fcckholen gescheitert: TypeError']);
    expect(stepOf('restore_failed')).toEqual({
      level: 'error', code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte', destination: firstFolder() },
      detail: 'TypeError: kaputt',
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it('marks a new folder it may not make (no right, read-only, full) with noWrite and the place, and writes the same step', async () => {
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'ENOSPC']) {
      steps = [];
      lines = [];
      const err = Object.assign(new Error(`${code}: mkdir`), { code });
      vi.mocked(makeRestoreFolder).mockRejectedValueOnce(err);
      expect(await restoreJob(deps(), request(), controller.signal)).toBe('error');
      // The step of an error outside the steps, as before, with the field and the place in which the folder was to be made.
      expect(codes()).toEqual(['restore_started', 'restore_failed']);
      expect(stepOf('restore_failed')).toEqual({
        level: 'error', code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte', noWrite: 1, parent }, detail: `Error: ${code}: mkdir`,
      });
      expect(lines).toEqual(['Zurückholen gescheitert: Error']);
      expect(restore).not.toHaveBeenCalled();
    }
    // Any other error of making the folder: as before, without the field.
    steps = [];
    vi.mocked(makeRestoreFolder).mockRejectedValueOnce(Object.assign(new Error('ENOENT: mkdir'), { code: 'ENOENT' }));
    expect(await restoreJob(deps(), request(), controller.signal)).toBe('error');
    expect(stepOf('restore_failed')!.data).toEqual({ reason: 'other', targetName: 'Lokale Platte' });
  });

  it('reports progress at once and then at most once a second', async () => {
    const start = Date.parse(TIME);
    let at = start;
    restore.mockImplementation(async (_repo, _id, _root, _includes, _target, _mode, opts) => {
      for (const [later, doneBytes] of [[500, 10], [1000, 20], [1500, 30], [2100, 40]] as const) {
        at = start + later;
        opts.onProgress?.({ percent: doneBytes / 100, doneBytes, totalBytes: 100, filesDone: 0, totalFiles: 1 });
      }
      return done();
    });
    expect(await restoreJob(deps({ now: () => new Date(at) }), request(), controller.signal)).toBe('ok');
    expect(progress).toEqual([
      { percent: null, doneBytes: 0, totalBytes: 0 },
      { percent: 0.2, doneBytes: 20, totalBytes: 100 },
      { percent: 0.4, doneBytes: 40, totalBytes: 100 },
    ]);
  });

  it('answers a stop as interrupted and a cancel as cancelled', async () => {
    restore.mockImplementation((_repo, _id, _root, _includes, _target, _mode, _opts, signal) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
      }));
    const cancelled = restoreJob(deps(), request(), controller.signal);
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await cancelled).toBe('cancelled');
    expect(stepOf('cancelled')).toMatchObject({ level: 'warning', data: { destination: firstFolder() } });

    steps = [];
    controller = new AbortController();
    const stopped = restoreJob(deps({ stopped: () => true }), request(), controller.signal);
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
    controller.abort('stop');
    expect(await stopped).toBe('interrupted');
    expect(codes()).toEqual(['restore_started', 'interrupted']);
    expect(stepOf('interrupted')).toMatchObject({ level: 'warning', data: { destination: path.join(parent, newFolderName('Dokumente', TIME, 2)) } });
  });

  // Beyond the brief's list: the other differences from the run of the app, each with a test of its own.

  it('says another target when the check found one, and calls nothing more', async () => {
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>();
    check.mockResolvedValue({ reachable: false, problem: 'other_target' });
    expect(await restoreJob(deps({ narrow }), request(), controller.signal)).toBe('error');
    expect(codes()).toEqual(['restore_started', 'target_unreachable']);
    expect(stepOf('target_unreachable')).toMatchObject({
      level: 'error', data: { targetName: 'Lokale Platte', targetKind: 'local', otherTarget: 1 },
    });
    expect(narrow).not.toHaveBeenCalled();
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
  });

  it('stops with signin_expired before restic', async () => {
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>();
    check.mockResolvedValue({ reachable: false, problem: 'signin_expired' });
    expect(await restoreJob(deps({ narrow }), request(), controller.signal)).toBe('error');
    expect(codes()).toEqual(['restore_started', 'signin_expired']);
    expect(stepOf('signin_expired')).toMatchObject({
      level: 'error', data: { targetName: 'Lokale Platte', targetKind: 'local' },
    });
    expect(narrow).not.toHaveBeenCalled();
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
  });

  it('stops with gdrive_access_refused before restic', async () => {
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>();
    const drive: RestoreJobTarget = { id: 't2', name: 'Google Drive', kind: 'gdrive' };
    check.mockResolvedValue({ reachable: false, problem: 'client_refused' });
    expect(await restoreJob(deps({ narrow, target: drive }), request({ targetId: drive.id }), controller.signal)).toBe('error');
    expect(codes()).toEqual(['restore_started', 'gdrive_access_refused']);
    expect(stepOf('gdrive_access_refused')).toEqual({
      level: 'error', code: 'gdrive_access_refused', data: { targetName: 'Google Drive', targetKind: 'gdrive' }, detail: null,
    });
    expect(narrow).not.toHaveBeenCalled();
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
    expect(listDir).not.toHaveBeenCalled();
    expect(walkTree).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('never stops with a step of Google for another kind that answers client_refused', async () => {
    const drive: RestoreJobTarget = { id: 't2', name: 'OneDrive', kind: 'onedrive' };
    check.mockResolvedValue({ reachable: false, problem: 'client_refused' });
    expect(await restoreJob(deps({ target: drive }), request({ targetId: drive.id }), controller.signal)).toBe('error');
    // As before this delivery: not reachable.
    expect(codes()).toEqual(['restore_started', 'target_unreachable']);
    expect(stepOf('target_unreachable')).toMatchObject({ level: 'error', data: { targetName: 'OneDrive', targetKind: 'onedrive' } });
    expect(restore).not.toHaveBeenCalled();
  });

  it('ends as a failed preview when narrow fails, and makes nothing', async () => {
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>(async () => {
      throw new ResticError('ls', 'other', 1, 'kaputt');
    });
    expect(await restoreJob(deps({ narrow }), request(), controller.signal)).toBe('warning');
    expect(stepOf('restore_failed')).toEqual({
      level: 'warning', code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte' }, detail: 'kaputt',
    });
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
  });

  it('gives narrow the limit of a search and ends at it as timed out', async () => {
    const limits = testLimits({ of: (call, kind) => (call === 'search' ? 1000 : LIMITS.of(call, kind)) });
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let result: string | null = null;
    const running = restoreJob(deps({ limits, narrow }), request(), controller.signal).then((end) => {
      result = end;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    vi.useRealTimers();
    expect(result).toBe('warning');
    expect(stepOf('restore_failed')).toMatchObject({ level: 'warning', data: { reason: 'timed_out', targetName: 'Lokale Platte' } });
    expect(narrow.mock.calls[0]![1].aborted).toBe(true);
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(restore).not.toHaveBeenCalled();
  });

  it('asks narrow nothing at the old place', async () => {
    const narrow = vi.fn<NonNullable<RestoreJobDeps['narrow']>>();
    const place = path.join(tmp, 'fehlt');
    const missing: RestorePlaces = { ...places, original: async (where) => ({ place: where, exists: false, realParent: tmp }) };
    const restorePreview = vi.fn<ResticClient['restorePreview']>();
    expect(await restoreJob(
      deps({ narrow, places: missing, restic: { restore, restorePreview, listDir, walkTree } }),
      request({ to: { kind: 'original', place, replace: false, shown: null } }), controller.signal,
    )).toBe('ok');
    expect(narrow).not.toHaveBeenCalled();
    expect(restore.mock.calls[0]![4]).toBe(place);
  });

  it('restic restore and the check after it take real when the place has one', async () => {
    // Etappe 8 (Design 3.6): the old place is a share link of Unraid (shown as written); restic, its preview and the walk
    // over the place get the real path on the pool, every step names the written place.
    const shown = '/mnt/user/exklusiv';
    const real = path.join(tmp, 'cache', 'exklusiv');
    fs.mkdirSync(real, { recursive: true });
    const restorePreview = vi.fn<ResticClient['restorePreview']>(async (_repo, _id, _root, _chosen, _place, onItem) => {
      onItem({ path: '/a.txt', action: 'restored', isDir: false, size: 5 });
      return { restored: 1, updated: 0, unchanged: 0 };
    });
    const lstat = vi.spyOn(fs.promises, 'lstat');
    const atLink: RestorePlaces = { ...places, original: async (where) => ({ place: where, exists: true, real }) };
    expect(await restoreJob(
      deps({ places: atLink, restic: { restore, restorePreview, listDir, walkTree } }),
      request({ to: { kind: 'original', place: shown, replace: false, shown: null } }), controller.signal,
    )).toBe('ok');
    expect(restorePreview.mock.calls[0]![4]).toBe(real);
    // The walk over the place looked at the real place and below it, nowhere else.
    expect(new Set(lstat.mock.calls.map(([p]) => String(p)))).toEqual(new Set([real, path.join(real, 'a.txt')]));
    expect(restore.mock.calls[0]![4]).toBe(real);
    expect(stepOf('restore_started')).toMatchObject({ data: { destination: shown, mode: 'keep' } });
    expect(stepOf('restore_done')).toMatchObject({ data: { destination: shown } });
    lstat.mockRestore();

    // Missing below the link: made in the real parent on the pool, named as written.
    steps = [];
    restore.mockClear();
    const missing: RestorePlaces = {
      ...places,
      original: async (where) => ({ place: where, exists: false, realParent: real, real: path.join(real, 'Neu') }),
    };
    expect(await restoreJob(
      deps({ places: missing, restic: { restore, restorePreview, listDir, walkTree } }),
      request({ to: { kind: 'original', place: `${shown}/Neu`, replace: false, shown: null } }), controller.signal,
    )).toBe('ok');
    expect(fs.statSync(path.join(real, 'Neu')).isDirectory()).toBe(true);
    expect(restore.mock.calls[0]![4]).toBe(path.join(real, 'Neu'));
    expect(stepOf('restore_done')).toMatchObject({ data: { destination: `${shown}/Neu` } });

    // A failure of restic names the written place too.
    steps = [];
    restore.mockRejectedValueOnce(new ResticError('restore', 'other', 1, ''));
    expect(await restoreJob(
      deps({ places: atLink, restic: { restore, restorePreview, listDir, walkTree } }),
      request({ to: { kind: 'original', place: shown, replace: false, shown: null } }), controller.signal,
    )).toBe('error');
    expect(stepOf('restore_failed')).toMatchObject({ data: { destination: shown } });
  });

  it('ends an order for the old place without the preview of restic before it touches anything', async () => {
    const original = vi.fn<RestorePlaces['original']>();
    expect(await restoreJob(
      deps({ places: { ...places, original } }),
      request({ to: { kind: 'original', place: path.join(tmp, 'Dokumente'), replace: false, shown: null } }), controller.signal,
    )).toBe('error');
    expect(stepOf('restore_failed')).toMatchObject({ level: 'error', data: { reason: 'other', targetName: 'Lokale Platte' } });
    expect(check).not.toHaveBeenCalled();
    expect(original).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it('ends without anything when the target is gone or restic is not wired', async () => {
    expect(await restoreJob(deps({ target: null }), request(), controller.signal)).toBe('error');
    expect(steps.at(-1)).toMatchObject({ level: 'error', code: 'restore_failed', data: { reason: 'other', targetName: null } });
    steps = [];
    expect(await restoreJob(deps({ restic: undefined }), request(), controller.signal)).toBe('error');
    expect(lines).toEqual(['Zur\u00fcckholen nicht eingerichtet']);
    expect(check).not.toHaveBeenCalled();
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  // Nach der Prüfung: an answer of narrow the job cannot prove to be a narrowing of the request ends the run as a failed
  // preview does, before the folder is made.
  describe("checks narrow's answer before anything is made", () => {
    type Answer = Awaited<ReturnType<NonNullable<RestoreJobDeps['narrow']>>>;

    /** The run of `paths` with narrow answering `answer` ends as a failed preview: no folder, no restic. */
    async function refused(paths: string[], answer: Answer): Promise<void> {
      steps = [];
      const { narrow } = narrowing(answer);
      expect(await restoreJob(deps({ narrow }), request({ paths }), controller.signal)).toBe('warning');
      expect(codes()).toEqual(['restore_started', 'restore_failed']);
      expect(stepOf('restore_failed')).toMatchObject({ level: 'warning', data: { reason: 'other', targetName: 'Lokale Platte' } });
      expect(stepOf('restore_failed')!.detail).toMatch(/^NarrowAnswerError: /u);
      expect(stepOf('restore_failed')!.data).not.toHaveProperty('destination');
      expect(fs.readdirSync(parent)).toEqual([]);
      expect(makeRestoreFolder).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    }

    it('excludes beside chosen paths', async () => {
      await refused(['/a.txt', '/b.txt'], { paths: ['/a.txt'], excludes: ['/b.txt'], skipped: [{ path: '/b.txt', why: 'case' }] });
    });

    it('excludes with nothing left', async () => {
      await refused([], { paths: 'nothing', excludes: ['/b.txt'], skipped: [{ path: '/', why: 'too_many', first: '/b.txt' }] });
    });

    it('a path that was not chosen and lies below none that was', async () => {
      await refused(['/a.txt'], { paths: ['/b.txt'], excludes: [], skipped: [] });
      // A neighbour with the same beginning is not below the chosen folder.
      await refused(['/Bilder'], { paths: ['/Bilder2/x.jpg'], excludes: [], skipped: [] });
      // Below the chosen folder only by its words: `..` leads out of it.
      await refused(['/Bilder'], { paths: ['/Bilder/../Vertr\u00e4ge'], excludes: [], skipped: [] });
      // The whole folder is asked with [] alone.
      await refused([], { paths: ['/a.txt'], excludes: [], skipped: [] });
    });

    it('the whole folder for chosen paths', async () => {
      await refused(['/a.txt'], { paths: [], excludes: [], skipped: [] });
    });

    it('nothing left without a reason', async () => {
      await refused(['/a.txt'], { paths: 'nothing', excludes: [], skipped: [] });
    });

    it('takes a chosen folder narrowed to its entries', async () => {
      const skipped: NarrowSkip[] = [{ path: '/Bilder/c:d.jpg', why: 'name', type: 'file' }];
      const { narrow } = narrowing({ paths: ['/Bilder/a.jpg', '/Bilder/b.jpg', '/c.txt'], excludes: [], skipped });
      expect(await restoreJob(deps({ narrow }), request({ paths: ['/Bilder', '/c.txt'] }), controller.signal)).toBe('warning');
      expect(restore.mock.calls[0]![3]).toEqual(['/Bilder/a.jpg', '/Bilder/b.jpg', '/c.txt']);
      expect(codes()).toEqual(['restore_started', 'restore_path_skipped', 'restore_done']);
    });

    it('takes an unchanged answer', async () => {
      const { narrow } = narrowing({ paths: ['/a.txt'], excludes: [], skipped: [] });
      expect(await restoreJob(deps({ narrow }), request(), controller.signal)).toBe('ok');
      expect(restore.mock.calls[0]![3]).toEqual(['/a.txt']);
      expect(restore.mock.calls[0]![6]).toMatchObject({ excludes: [] });
    });
  });
});
