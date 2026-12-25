import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DockerCatalog } from '../docker/catalog.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { ContainerStore } from '../store/containers.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { DestinationError } from '../restore/destination.ts';
import { LIMITS, PREVIEW_VALID_MS, SHUTDOWN_WAIT_DEFAULT_S, testLimits, type Limits } from '../limits.ts';
import { AreaStore } from '../store/areas.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import { FakeVm } from '../vm/fake.ts';
import { MANIFEST_FILE, serializeManifest, type VmManifest } from '../vm/manifest.ts';
import { ResticClient, ResticError, type DumpCall, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { ReadGate, TargetBusyError, type Lease } from '../restore/gate.ts';
import { PreviewStore } from '../restore/previews.ts';
import { StateIndex } from './state-index.ts';
import { hostName } from '../runs/runner.ts';
import { RunEvents } from '../runs/events.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { areaOfRef, folderRef, restoreFolders, type FolderRef } from './catalog.ts';
import { StateRootError } from '../restore/errors.ts';
import {
  RestoreService, StateNotFoundError, StatePathNotFoundError, StateUnsupportedError, TargetUnreachableError,
} from './service.ts';

// The cap of the files a preview keeps, small enough for a test.
vi.mock('../restore/caps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../restore/caps.ts')>();
  return { ...actual, PREVIEW_UPDATED_MAX: 2 };
});

const SERVER = 'Mein Server';
const HOST = hostName(SERVER);
const REACHABLE: TargetHealth = { reachable: true, freeBytes: null, totalBytes: null };

/** All bytes of a download, after restic ended well. */
async function readAll(call: DumpCall): Promise<Buffer> {
  const chunks: Buffer[] = [];
  call.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await call.done;
  return Buffer.concat(chunks);
}

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

describe('RestoreService', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let passwordFile: string;
  let sharesRoot: string;
  let source: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let pairs: PairStore;
  let targets: TargetStore;
  let restic: ResticClient;
  let events: RunEvents;
  let previews: PreviewStore;
  let gate: ReadGate;
  let clock: number;
  let targetService: { access: Mock<(target: Target) => RepoAccess>; checkShared: Mock<(id: string) => Promise<TargetHealth>> };
  let target: Target;
  let item: Item;
  /** The state the set-up made of `source`. */
  let stateId: string;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  function repoOf(t: Pick<Target, 'location'>): RepoAccess {
    return { location: t.location, passwordFile };
  }

  /** restic without the client: for states with a time or with two paths, and to delete a state behind the app's back. */
  function resticRaw(args: string[]): string {
    // TZ as the client passes it (client.ts, env()): restic reads a --time in that zone, and the tests compare local hours.
    // Without it, a container without /etc/localtime makes restic fall back to UTC while Node keeps TZ.
    const result = runResticForTest(binary, args, { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: cacheDir, ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}) });
    if (result.status !== 0) throw new Error(`restic ${args[0]} ended with ${result.status}: ${result.stderr}`);
    return result.stdout;
  }

  /** A state of `paths` with the tags a run writes for `itemId`, at `time` (restic's local time), by `host`. */
  function backupAt(t: Target, itemId: string, paths: string[], time: string, host = HOST): void {
    resticRaw(['backup', '--json', `--repo=${t.location}`, `--host=${host}`, '--tag=kind-folder', `--tag=item-${itemId}`, '--tag=name-x',
      `--time=${time}`, '--', ...paths]);
  }

  async function newTarget(name: string, folder: string): Promise<Target> {
    const location = path.join(tmp, folder);
    const repoId = await restic.init({ location, passwordFile });
    return targets.add({ name, kind: 'local', location, repoId });
  }

  async function backup(t: Target, it: Item, dir = source): Promise<string> {
    const outcome = await restic.backup(repoOf(t), { paths: [dir], excludes: [], tags: ['kind-folder', `item-${it.id}`, 'name-x'], host: HOST });
    return outcome.snapshotId;
  }

  function makeService(
    over: {
      limits?: Limits; gate?: ReadGate; metaPrefix?: string; vmMetaPrefix?: string; statesHost?: () => string; targetKinds?: TargetKindStore;
    } = {},
  ): RestoreService {
    return new RestoreService({
      items, pairs, targets, restic, targetService, gate: over.gate ?? gate, events, sharesRoot, dataRoot: path.join(tmp, 'mnt'),
      serverName: SERVER, metaPrefix: over.metaPrefix, vmMetaPrefix: over.vmMetaPrefix, limits: over.limits, previews, now: () => clock,
      statesHost: over.statesHost, targetKinds: over.targetKinds,
    });
  }

  function refOf(t: Target = target, it: Item = item): FolderRef {
    const ref = folderRef({ items, pairs, targets }, t.id, it.id);
    if (ref === null) throw new Error('no ref');
    return ref;
  }

  /**
   * A target with one state of `source` for the folder `item`, in a new temp folder with its own database: what every
   * test starts from.
   */
  async function makeWorld(): Promise<void> {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-app-restore-')));
    cacheDir = path.join(tmp, 'cache');
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    sharesRoot = path.join(tmp, 'mnt', 'user');
    source = path.join(sharesRoot, 'Dokumente');
    writeFiles(source, { 'a.txt': 'aaa', 'b.txt': 'bbb', 'c.txt': 'ccc', 'Verträge/miete.pdf': 'miete', 'Verträge/kauf.pdf': 'kauf' });
    db = openDatabase(path.join(tmp, 'config'));
    items = new ItemStore(db);
    pairs = new PairStore(db);
    targets = new TargetStore(db);
    restic = new ResticClient({ binary, cacheDir });
    target = await newTarget('Lokale Platte', 'ziel1');
    item = items.addFolder(source, [], [target.id]);
    pairs.ensure(item.id, target.id);
    stateId = await backup(target, item);
  }

  function dropWorld(): void {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /** What no test shares with another: events, clock, previews, gate and the stub of the target service. */
  beforeEach(() => {
    events = new RunEvents();
    clock = 1_000_000;
    previews = new PreviewStore(PREVIEW_VALID_MS, () => clock);
    gate = new ReadGate({ drainMs: 100, waitMs: 200, abortWaitMs: 15_000, readsPerTarget: () => 2 });
    targetService = { access: vi.fn((t: Target) => repoOf(t)), checkShared: vi.fn(async () => REACHABLE) };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Tests that only read share one target and one source, made once: none of them writes to either (a preview is a
  // dry run) or changes the database.
  describe('on a target made once, only reading', () => {
    beforeAll(makeWorld, 60_000);
    afterAll(dropWorld);

    // Etappe 13 (B2): the list is kept ten minutes (STATES_LIST_MS), and still dropped at every change.
    it('reads a state once per ten minutes and again after a run', async () => {
      const service = makeService();
      const listStates = vi.spyOn(restic, 'listStates');
      expect((await service.states(refOf())).map((s) => s.id)).toEqual([stateId]);
      await service.states(refOf());
      expect(listStates).toHaveBeenCalledTimes(1);
      events.emit({ type: 'changed', what: 'runs' });
      await service.states(refOf());
      expect(listStates).toHaveBeenCalledTimes(2);
      clock += 599_999;
      await service.states(refOf());
      expect(listStates).toHaveBeenCalledTimes(2);
      clock += 1;
      await service.states(refOf());
      expect(listStates).toHaveBeenCalledTimes(3);
      expect(service.cachedCount(target.id, item.id)).toBe(1);
      expect(service.cachedCount(target.id, 'anderer')).toBeNull();
    });

    // Etappe 13 (B1): a read trusts a successful check for READ_CHECK_FRESH_MS.
    it('trusts a successful check for a minute, never a failed one, and forgets it when the targets change', async () => {
      const service = makeService();
      const search = (): Promise<unknown> => service.search(refOf(), stateId, 'miete');
      await service.states(refOf());
      await service.entries(refOf(), stateId, '/', 0);
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(1);
      clock += 59_999;
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(1);
      clock += 1;
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(2);
      // Another change keeps it; a change of the targets drops it.
      events.emit({ type: 'changed', what: 'runs' });
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(2);
      events.emit({ type: 'changed', what: 'targets' });
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(3);
      // A failed check is not kept: the next read asks again.
      events.emit({ type: 'changed', what: 'targets' });
      targetService.checkShared.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
      await expect(search()).rejects.toBeInstanceOf(TargetUnreachableError);
      expect(targetService.checkShared).toHaveBeenCalledTimes(4);
      await search();
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(5);
      // A check that failed with an error is not kept either.
      events.emit({ type: 'changed', what: 'targets' });
      targetService.checkShared.mockRejectedValueOnce(new Error('kaputt'));
      await expect(search()).rejects.toThrow('kaputt');
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(7);
    });

    // Found by the review of stage 13: within that minute a target can go away. The read that fails then asks the target
    // itself and ends the trust: the answer is target_unreachable, not restic's error (an unexpected error to the page).
    it('ends the trust when a read fails: a target that went away is target_unreachable', async () => {
      const service = makeService();
      const search = (): Promise<unknown> => service.search(refOf(), stateId, 'miete');
      await search();
      expect(targetService.checkShared).toHaveBeenCalledTimes(1);
      const walkTree = vi.spyOn(restic, 'walkTree').mockRejectedValue(new ResticError('ls', 'other', 1, ''));
      targetService.checkShared.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      await expect(search()).rejects.toBeInstanceOf(TargetUnreachableError);
      expect(walkTree).toHaveBeenCalledTimes(1);
      expect(targetService.checkShared).toHaveBeenCalledTimes(2);
      // The trust has ended: the next read asks before its restic.
      await expect(search()).rejects.toBeInstanceOf(TargetUnreachableError);
      expect(targetService.checkShared).toHaveBeenCalledTimes(3);
      expect(walkTree).toHaveBeenCalledTimes(1);
      // A target that is still there keeps restic's error.
      targetService.checkShared.mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
      await expect(search()).rejects.toMatchObject({ name: 'ResticError', kind: 'other' });
    });

    // Etappe 13 (B4, B5): with the index, a state is walked once and then browsed without restic; a target that is gone
    // takes its states out of the index, at the start and at every change of the targets.
    it('browses a state from the index once it was walked, and keeps only the states of targets that exist', async () => {
      const index = StateIndex.open(path.join(tmp, `index-${Date.now()}`, 'index.db'), { now: () => clock });
      try {
        const old = index.begin('weg', stateId)!;
        old.finish();
        const service = new RestoreService({
          items, pairs, targets, restic, targetService, gate, events, sharesRoot, dataRoot: path.join(tmp, 'mnt'), serverName: SERVER, previews,
          now: () => clock, index,
        });
        expect(index.status('weg', stateId)).toBeNull();
        const walkState = vi.spyOn(restic, 'walkState');
        expect((await service.entries(refOf(), stateId, '/', 0)).entries.map((e) => e.name)).toEqual(['Verträge', 'a.txt', 'b.txt', 'c.txt']);
        await vi.waitFor(() => expect(index.status(target.id, stateId)).toBe('complete'), { timeout: 30_000 });
        expect(walkState).toHaveBeenCalledTimes(1);
        const listDir = vi.spyOn(restic, 'listDir');
        expect((await service.entries(refOf(), stateId, '/Verträge', 0)).entries.map((e) => e.name)).toEqual(['kauf.pdf', 'miete.pdf']);
        expect(listDir).not.toHaveBeenCalled();
        // A target the app no longer has: its states go at the next change of the targets.
        vi.spyOn(targets, 'list').mockReturnValue([]);
        events.emit({ type: 'changed', what: 'runs' });
        expect(index.status(target.id, stateId)).toBe('complete');
        events.emit({ type: 'changed', what: 'targets' });
        expect(index.status(target.id, stateId)).toBeNull();
      } finally {
        index.close();
      }
    });

    it('keeps no check that began before the targets changed', async () => {
      const service = makeService();
      await service.states(refOf());
      events.emit({ type: 'changed', what: 'targets' });
      const answer = Promise.withResolvers<TargetHealth>();
      targetService.checkShared.mockReturnValueOnce(answer.promise);
      const reading = service.search(refOf(), stateId, 'miete');
      await vi.waitFor(() => expect(targetService.checkShared).toHaveBeenCalledTimes(2));
      events.emit({ type: 'changed', what: 'targets' });
      answer.resolve(REACHABLE);
      await reading;
      await service.search(refOf(), stateId, 'miete');
      expect(targetService.checkShared).toHaveBeenCalledTimes(3);
    });

    it('answers state_path_not_found for a folder the state does not have', async () => {
      const service = makeService();
      await expect(service.entries(refOf(), stateId, '/gibt-es-nicht', 0)).rejects.toBeInstanceOf(StatePathNotFoundError);
      await expect(service.entries(refOf(), stateId, '/a.txt', 0)).rejects.toBeInstanceOf(StatePathNotFoundError);
      expect((await service.entries(refOf(), stateId, '/Verträge', 0)).entries.map((e) => [e.name, e.type])).toEqual([['kauf.pdf', 'file'], ['miete.pdf', 'file']]);
    });

    it('offers keep only when the preview fails', async () => {
      const service = makeService();
      vi.spyOn(restic, 'restorePreview').mockRejectedValueOnce(new ResticError('restore', 'other', 1, ''));
      const preview = await service.preview(refOf(), stateId, []);
      expect(preview).toMatchObject({ previewFailed: true, previewId: null, replaceOffered: false, placeMissing: false, place: source });
    });

    it('opens a download of a file and of a folder as zip', async () => {
      const service = makeService();
      const signal = new AbortController().signal;
      const file = await service.openDownload(refOf(), stateId, '/Verträge/miete.pdf', signal);
      expect(file).toMatchObject({ name: 'miete.pdf', zip: false });
      expect((await readAll(file.call)).toString('utf8')).toBe('miete');
      file.lease.leave();

      const folder = await service.openDownload(refOf(), stateId, '/Verträge', signal);
      expect(folder).toMatchObject({ name: 'Verträge.zip', zip: true });
      const zip = await readAll(folder.call);
      folder.lease.leave();
      expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
      expect(zip.includes(Buffer.from('Verträge/miete.pdf'))).toBe(true);

      const whole = await service.openDownload(refOf(), stateId, '/', signal);
      expect(whole).toMatchObject({ name: 'Dokumente.zip', zip: true });
      const all = await readAll(whole.call);
      whole.lease.leave();
      expect(all.includes(Buffer.from('Dokumente/Verträge/miete.pdf'))).toBe(true);
      expect(all.includes(Buffer.from('Dokumente/a.txt'))).toBe(true);

      const dump = vi.spyOn(restic, 'dump');
      const dumpZip = vi.spyOn(restic, 'dumpZip');
      const dumpTar = vi.spyOn(restic, 'dumpTar');
      await expect(service.openDownload(refOf(), stateId, '/nicht-da.txt', signal)).rejects.toBeInstanceOf(StatePathNotFoundError);
      await expect(service.openDownload(refOf(), stateId, '/gibt-es-nicht/x.txt', signal)).rejects.toBeInstanceOf(StatePathNotFoundError);
      // A missing folder for a browser on Windows: no tar either.
      await expect(service.openDownload(refOf(), stateId, '/gibt-es-nicht', signal, 'windows')).rejects.toBeInstanceOf(StatePathNotFoundError);
      expect(dump).not.toHaveBeenCalled();
      expect(dumpZip).not.toHaveBeenCalled();
      expect(dumpTar).not.toHaveBeenCalled();
    });

    it('answers target_unreachable without restic when the check says no', async () => {
      const service = makeService();
      targetService.checkShared.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000 });
      const listStates = vi.spyOn(restic, 'listStates');
      const error = await service.states(refOf()).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(TargetUnreachableError);
      expect(error).toMatchObject({ timedOutAfterMs: 60_000 });
      await expect(service.former(target.id)).rejects.toBeInstanceOf(TargetUnreachableError);
      expect(listStates).not.toHaveBeenCalled();
    });

    // F7: the check of the target lies outside what a failed preview catches: no "Behalten" for a target that is not there.
    it('answers target_unreachable for a preview when the check says no', async () => {
      const service = makeService();
      // The list of states is known: only the preview asks the target, once the check of the list is no longer trusted
      // (Etappe 13, B1: READ_CHECK_FRESH_MS).
      await service.states(refOf());
      clock += 60_000;
      targetService.checkShared.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      const restorePreview = vi.spyOn(restic, 'restorePreview');
      const error = await service.preview(refOf(), stateId, []).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(TargetUnreachableError);
      expect(error).toMatchObject({ message: 'target_unreachable' });
      expect((error as TargetUnreachableError).timedOutAfterMs).toBeUndefined();
      expect(targetService.checkShared).toHaveBeenCalledWith(target.id);
      expect(restorePreview).not.toHaveBeenCalled();
    });

    it('searches a state by name', async () => {
      const service = makeService();
      expect(await service.search(refOf(), stateId, 'MIETE')).toEqual({
        matches: [{ path: '/Verträge/miete.pdf', type: 'file', size: 5, mtime: expect.any(String) }], truncated: false,
      });
      await expect(service.search(refOf(), stateId, 'mi')).rejects.toBeInstanceOf(TypeError);
    });

    it('gives the name of the server as a run writes it', () => {
      expect(makeService().hostName()).toBe(HOST);
      expect(HOST).toBe('Mein-Server');
    });

    describe('at the gate', () => {
      type Read = (service: RestoreService) => Promise<unknown>;
      const reads: [string, Read][] = [
        ['states', (s) => s.states(refOf())],
        ['entries', (s) => s.entries(refOf(), stateId, '/', 0)],
        ['search', (s) => s.search(refOf(), stateId, 'miete')],
        ['preview', (s) => s.preview(refOf(), stateId, [])],
        ['download', (s) => s.openDownload(refOf(), stateId, '/a.txt', new AbortController().signal)],
        // A folder for a browser on Windows: the ZIP for Windows from restic's tar.
        ['download of a folder for Windows', (s) => s.openDownload(refOf(), stateId, '/Verträge', new AbortController().signal, 'windows')],
        ['former', (s) => s.former(target.id)],
        ['freshStates', (s) => s.freshStates(refOf())],
      ];

      it.each(reads)('answers target_busy to reads while the target\'s gate is closed: %s', async (_name, read) => {
        const service = makeService();
        const calls = (['listStates', 'listDir', 'walkTree', 'restorePreview', 'dump', 'dumpZip', 'dumpTar'] as const).map((name) => vi.spyOn(restic, name));
        await gate.close(target.id);
        try {
          await expect(read(service)).rejects.toBeInstanceOf(TargetBusyError);
        } finally {
          gate.open(target.id);
        }
        expect(targetService.checkShared).not.toHaveBeenCalled();
        for (const call of calls) expect(call).not.toHaveBeenCalled();
      });

      /** The leases the gate lends, each with its leave as a spy. */
      function watchLeases(of: ReadGate): Mock<() => void>[] {
        const leaves: Mock<() => void>[] = [];
        const enter = of.enter.bind(of);
        vi.spyOn(of, 'enter').mockImplementation(async (id: string, signal?: AbortSignal): Promise<Lease> => {
          const lease = await enter(id, signal);
          const leave = vi.fn(() => lease.leave());
          leaves.push(leave);
          return { signal: lease.signal, leave };
        });
        return leaves;
      }

      it('holds a read at the gate until its restic has ended', async () => {
        const service = makeService();
        const leaves = watchLeases(gate);
        const real = restic.listStates.bind(restic);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let leftWhileRunning: number | null = null;
        vi.spyOn(restic, 'listStates').mockImplementation(async (...args: Parameters<ResticClient['listStates']>) => {
          const result = await real(...args);
          await held;
          leftWhileRunning = leaves.reduce((n, leave) => n + leave.mock.calls.length, 0);
          return result;
        });
        const reading = service.states(refOf());
        await vi.waitFor(() => expect(leaves).toHaveLength(1));
        release();
        await reading;
        expect(leftWhileRunning).toBe(0);
        expect(leaves[0]).toHaveBeenCalledTimes(1);

        // A download keeps its lease until the caller leaves it, once call.done has settled.
        const download = await service.openDownload(refOf(), stateId, '/a.txt', new AbortController().signal);
        const last = leaves.at(-1)!;
        expect(last).not.toHaveBeenCalled();
        await readAll(download.call);
        expect(last).not.toHaveBeenCalled();
        download.lease.leave();
        expect(last).toHaveBeenCalledTimes(1);
        // Every lease of the requests was left.
        for (const leave of leaves) expect(leave).toHaveBeenCalled();
      });

      it('holds one lease per request', async () => {
        const one = new ReadGate({ drainMs: 100, waitMs: 200, abortWaitMs: 15_000, readsPerTarget: () => 1 });
        const service = makeService({ gate: one });
        // Nothing is cached: state() reads, leaves, then the folder is read.
        expect((await service.entries(refOf(), stateId, '/Verträge', 0)).total).toBe(2);
        events.emit({ type: 'changed', what: 'runs' });
        const download = await service.openDownload(refOf(), stateId, '/a.txt', new AbortController().signal);
        expect((await readAll(download.call)).toString('utf8')).toBe('aaa');
        download.lease.leave();
        events.emit({ type: 'changed', what: 'runs' });
        expect((await service.search(refOf(), stateId, 'kauf')).matches).toHaveLength(1);
        events.emit({ type: 'changed', what: 'runs' });
        expect((await service.preview(refOf(), stateId, ['/a.txt'])).previewFailed).toBe(false);
      });

      /** A restic call that runs until it is aborted, then ends as restic does: cancelled. */
      const untilAborted = (command: string) => (...args: unknown[]): Promise<never> => new Promise((_resolve, reject) => {
        const signal = args.findLast((arg): arg is AbortSignal => arg instanceof AbortSignal)!;
        signal.addEventListener('abort', () => reject(new ResticError(command, 'cancelled', null, '')), { once: true });
      });
      const aborted: [string, 'walkTree' | 'restorePreview', (service: RestoreService) => Promise<unknown>][] = [
        ['search', 'walkTree', (service) => service.search(refOf(), stateId, 'miete')],
        // The preview catches its own failures (only "Behalten" then): the gate's abort must still be target_busy.
        ['preview', 'restorePreview', (service) => service.preview(refOf(), stateId, [])],
      ];

      it.each(aborted)('answers a read the gate aborted as target_busy: %s', async (_name, call, read) => {
        const service = makeService();
        await service.states(refOf());
        const running = vi.spyOn(restic, call).mockImplementation(untilAborted(call === 'walkTree' ? 'ls' : 'restore'));
        const reading = read(service).then((answer) => ({ answer }), (err: unknown) => err);
        await vi.waitFor(() => expect(running).toHaveBeenCalled());
        await gate.close(target.id);
        gate.open(target.id);
        const error = await reading;
        expect(error).toBeInstanceOf(TargetBusyError);
        expect(error).not.toBeInstanceOf(ResticError);
      });

      it('reads states fresh at the gate for check-delete', async () => {
        const of = vi.fn((call: Parameters<Limits['of']>[0], kind: Parameters<Limits['of']>[1]) => LIMITS.of(call, kind));
        const service = makeService({ limits: testLimits({ of }) });
        const listStates = vi.spyOn(restic, 'listStates');
        await service.states(refOf());
        expect(listStates).toHaveBeenCalledTimes(1);
        of.mockClear();
        const fresh = await service.freshStates(refOf());
        expect(listStates).toHaveBeenCalledTimes(2);
        expect(of).toHaveBeenCalledWith('countStates', 'local');
        expect(fresh.map((s) => s.id)).toEqual([stateId]);
        expect(fresh[0]).toMatchObject({ host: HOST, paths: [source] });
        // It fills the cache of the list.
        await service.states(refOf());
        expect(listStates).toHaveBeenCalledTimes(2);
        await gate.close(target.id);
        try {
          await expect(service.freshStates(refOf())).rejects.toBeInstanceOf(TargetBusyError);
        } finally {
          gate.open(target.id);
        }
        expect(listStates).toHaveBeenCalledTimes(2);
      });

      it('uses the count-states limit for every list of states', async () => {
        // A limit of 1 ms for the lists of states alone: each of them ends at it, nothing else does.
        const of = vi.fn((call: Parameters<Limits['of']>[0], kind: Parameters<Limits['of']>[1]) => (call === 'countStates' ? 1 : LIMITS.of(call, kind)));
        const service = makeService({ limits: testLimits({ of }) });
        for (const read of [() => service.states(refOf()), () => service.former(target.id), () => service.freshStates(refOf())]) {
          of.mockClear();
          await expect(read()).rejects.toMatchObject({ kind: 'timed_out', limitMs: 1 });
          expect(of).toHaveBeenCalledWith('countStates', 'local');
        }
      });
    });
  });

  // Tests that change the target, the source or the database get their own.
  describe('on a target of their own', () => {
    beforeEach(makeWorld, 60_000);
    afterEach(dropWorld);

    it('lists states newest first with leavesSoon only where retention works', async () => {
      const other = path.join(sharesRoot, 'Fotos');
      writeFiles(other, { 'f.jpg': 'f' });
      const fotos = items.addFolder(other, [], [target.id]);
      pairs.ensure(fotos.id, target.id);
      items.update(fotos.id, { retention: { daily: 1, weekly: 0, monthly: 0 } });
      // Three states on the same day.
      backupAt(target, fotos.id, [other], '2026-11-02 01:00:00');
      backupAt(target, fotos.id, [other], '2026-11-02 03:00:00');
      backupAt(target, fotos.id, [other], '2026-11-02 02:00:00');
      const service = makeService();

      const states = await service.states(refOf(target, fotos));
      expect(states.map((s) => new Date(s.time).getHours())).toEqual([3, 2, 1]);
      expect(states.map((s) => s.newest)).toEqual([true, false, false]);
      // 1/0/0 keeps the newest of the day: the oldest leaves soon (and so does the one between).
      expect(states.map((s) => s.leavesSoon)).toEqual([false, true, true]);
      for (const state of states) {
        expect(state.id).toMatch(/^[0-9a-f]{64}$/);
        expect(state.sizeBytes).toBe(1);
        expect(state.files).toBe(1);
        expect(typeof state.addedBytes).toBe('number');
      }

      // A hold, unticked, switched off: retention rests, nothing leaves soon.
      items.setSourceState(fotos.id, { holdBytes: 100 });
      expect((await service.states(refOf(target, fotos))).map((s) => s.leavesSoon)).toEqual([false, false, false]);
      items.setSourceState(fotos.id, { holdBytes: null });
      items.update(fotos.id, { targetIds: [] });
      expect((await service.states(refOf(target, fotos))).map((s) => s.leavesSoon)).toEqual([false, false, false]);
      items.update(fotos.id, { targetIds: [target.id], enabled: false });
      expect((await service.states(refOf(target, fotos))).map((s) => s.leavesSoon)).toEqual([false, false, false]);
      items.update(fotos.id, { enabled: true });
      expect((await service.states(refOf(target, fotos))).map((s) => s.leavesSoon)).toEqual([false, true, true]);
    });

    // Etappe 9 (Design 3, 6): the same precedence as restic forget after a backup (runner.kinds.test.ts).
    it('the preview of states that would go keeps by item ?? kind ?? target', async () => {
      const other = path.join(sharesRoot, 'Fotos');
      writeFiles(other, { 'f.jpg': 'f' });
      const fotos = items.addFolder(other, [], [target.id]);
      pairs.ensure(fotos.id, target.id);
      // Three states on the same day.
      backupAt(target, fotos.id, [other], '2026-11-02 01:00:00');
      backupAt(target, fotos.id, [other], '2026-11-02 03:00:00');
      backupAt(target, fotos.id, [other], '2026-11-02 02:00:00');
      const kinds = new TargetKindStore(db);
      const service = makeService({ targetKinds: kinds });
      const leaving = async (by = service): Promise<boolean[]> => (await by.states(refOf(target, fotos))).map((s) => s.leavesSoon);
      const ONE_A_DAY = { daily: 1, weekly: 0, monthly: 0 };

      // The target's numbers (7/4/12): the newest and the oldest stay, the one between goes.
      expect(targets.get(target.id)!.retention).toEqual({ daily: 7, weekly: 4, monthly: 12 });
      expect(await leaving()).toEqual([false, true, false]);
      // Numbers of Docker in this target are not those of a folder.
      kinds.set(target.id, 'docker', { retention: ONE_A_DAY });
      expect(await leaving()).toEqual([false, true, false]);
      // The folders' numbers in this target: 1/0/0 keeps the newest of the day alone.
      kinds.set(target.id, 'folders', { retention: ONE_A_DAY });
      expect(await leaving()).toEqual([false, true, true]);
      // Own numbers of the folder go before those of its kind.
      items.update(fotos.id, { retention: { daily: 7, weekly: 0, monthly: 0 } });
      expect(await leaving()).toEqual([false, true, false]);
      // Back to „wie das Ziel": the kind's numbers again.
      items.update(fotos.id, { retention: null });
      expect(await leaving()).toEqual([false, true, true]);
      // Without the store of the kinds (R16): the target's numbers, as before Etappe 9.
      expect(await leaving(makeService())).toEqual([false, true, false]);
    });

    it('answers state_not_found before any cached folder', async () => {
      const service = makeService();
      const listDir = vi.spyOn(restic, 'listDir');
      const first = await service.entries(refOf(), stateId, '/', 0);
      expect(first.entries.map((e) => e.name)).toEqual(['Verträge', 'a.txt', 'b.txt', 'c.txt']);
      expect(listDir).toHaveBeenCalledTimes(1);
      // The folder comes from the cache now.
      await service.entries(refOf(), stateId, '/', 0);
      expect(listDir).toHaveBeenCalledTimes(1);

      resticRaw(['forget', `--repo=${target.location}`, '--', stateId]);
      events.emit({ type: 'changed', what: 'runs' });
      await expect(service.entries(refOf(), stateId, '/', 0)).rejects.toBeInstanceOf(StateNotFoundError);
      await expect(service.search(refOf(), stateId, 'miete')).rejects.toBeInstanceOf(StateNotFoundError);
      await expect(service.openDownload(refOf(), stateId, '/a.txt', new AbortController().signal)).rejects.toBeInstanceOf(StateNotFoundError);
      expect(listDir).toHaveBeenCalledTimes(1);
    });

    it('reads every target through its own access', async () => {
      const second = await newTarget('SFTP', 'ziel2');
      pairs.ensure(item.id, second.id);
      const secondState = await backup(second, item);
      const service = makeService();
      for (const [t, id] of [[second, secondState], [target, stateId]] as const) {
        targetService.access.mockClear();
        targetService.checkShared.mockClear();
        await service.states(refOf(t));
        await service.entries(refOf(t), id, '/Verträge', 0);
        await service.search(refOf(t), id, 'miete');
        await service.preview(refOf(t), id, ['/a.txt']);
        const download = await service.openDownload(refOf(t), id, '/a.txt', new AbortController().signal);
        await readAll(download.call);
        download.lease.leave();
        await service.freshStates(refOf(t));
        await service.former(t.id);
        expect(targetService.access.mock.calls.length).toBeGreaterThanOrEqual(7);
        for (const [given] of targetService.access.mock.calls) expect(given.id).toBe(t.id);
        for (const [given] of targetService.checkShared.mock.calls) expect(given).toBe(t.id);
      }
    });

    it('refuses a state with two paths', async () => {
      const more = path.join(sharesRoot, 'Mehr');
      writeFiles(more, { 'm.txt': 'm' });
      backupAt(target, item.id, [source, more], '2026-11-03 03:00:00');
      const service = makeService();
      const two = (await service.states(refOf())).find((s) => s.id !== stateId)!;
      await expect(service.state(refOf(), two.id)).rejects.toBeInstanceOf(StateUnsupportedError);
      await expect(service.entries(refOf(), two.id, '/', 0)).rejects.toBeInstanceOf(StateUnsupportedError);
      await expect(service.state(refOf(), stateId)).resolves.toMatchObject({ id: stateId, paths: [source] });
    });

    it('previews the old place and stores what it showed', async () => {
      const service = makeService();
      // Since the state: a.txt changed here, b.txt went away.
      writeFiles(source, { 'a.txt': 'hier geändert, länger' });
      const time = new Date('2026-10-05T08:09:10.000Z');
      fs.utimesSync(path.join(source, 'a.txt'), time, time);
      fs.rmSync(path.join(source, 'b.txt'));

      const preview = await service.preview(refOf(), stateId, []);
      expect(preview).toMatchObject({
        restored: 1, updated: 1, unchanged: 3, placeMissing: false, previewFailed: false, replaceOffered: true, place: source, skipped: [],
      });
      expect(preview.updatedNames).toEqual([{ path: '/a.txt', sizeHere: Buffer.byteLength('hier geändert, länger'), mtimeHere: '2026-10-05T08:09:10.000Z' }]);
      expect(preview.previewId).not.toBeNull();
      const stored = previews.get(preview.previewId!, { targetId: target.id, stateId, paths: [], place: source });
      expect(stored).not.toBeNull();
      expect([...stored!.updated!.entries()]).toEqual([['/a.txt', { sizeHere: Buffer.byteLength('hier geändert, länger'), mtimeHere: '2026-10-05T08:09:10.000Z' }]]);
      // Nothing was written.
      expect(fs.existsSync(path.join(source, 'b.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(source, 'a.txt'), 'utf8')).toBe('hier geändert, länger');

      // Over the cap (2 here): no replace, stored with updated null.
      writeFiles(source, { 'b.txt': 'anders', 'c.txt': 'auch anders' });
      const over = await service.preview(refOf(), stateId, ['/a.txt', '/b.txt', '/c.txt']);
      expect(over).toMatchObject({ updated: 3, replaceOffered: false, previewFailed: false, updatedNames: [] });
      expect(over.previewId).not.toBeNull();
      expect(previews.get(over.previewId!, { targetId: target.id, stateId, paths: ['/c.txt', '/b.txt', '/a.txt'], place: source }))
        .toMatchObject({ updated: null });
    });

    it('answers placeMissing without restic', async () => {
      const service = makeService();
      await service.states(refOf());
      fs.rmSync(source, { recursive: true });
      const restorePreview = vi.spyOn(restic, 'restorePreview');
      expect(await service.preview(refOf(), stateId, [])).toEqual({
        previewId: null, restored: 0, updated: 0, unchanged: 0, updatedNames: [], placeMissing: true, previewFailed: false,
        replaceOffered: false, place: source, skipped: [],
      });
      expect(restorePreview).not.toHaveBeenCalled();
    });

    it('the preview of a share link walks the real place and shows the written one', async () => {
      // Etappe 8 (Design 3.6, P5): an exclusive share, Unraid's link user/Exklusiv → ../cache/Exklusiv (a junction on
      // Windows). Its state carries the real path (B11); the old place is the share, walked at the pool.
      const pool = path.join(tmp, 'mnt', 'cache', 'Exklusiv');
      writeFiles(pool, { 'notiz.txt': 'alt', 'liste.txt': 'Milch' });
      const share = path.join(sharesRoot, 'Exklusiv');
      if (process.platform === 'win32') fs.symlinkSync(pool, share, 'junction');
      else fs.symlinkSync(path.join('..', 'cache', 'Exklusiv'), share);
      const exclusive = items.addFolder(share, [], [target.id]);
      pairs.ensure(exclusive.id, target.id);
      const id = await backup(target, exclusive, pool);
      writeFiles(pool, { 'notiz.txt': 'hier geändert' });
      fs.rmSync(path.join(pool, 'liste.txt'));
      const service = makeService();
      const restorePreview = vi.spyOn(restic, 'restorePreview');
      const preview = await service.preview(refOf(target, exclusive), id, []);
      expect(preview).toMatchObject({ restored: 1, updated: 1, unchanged: 0, placeMissing: false, previewFailed: false, place: share, skipped: [] });
      expect(restorePreview.mock.calls[0]![4]).toBe(pool);
      expect(preview.updatedNames.map((one) => one.path)).toEqual(['/notiz.txt']);
      expect(previews.get(preview.previewId!, { targetId: target.id, stateId: id, paths: [], place: share })).not.toBeNull();
      // Nothing was written, and the link is still a link.
      expect(fs.readFileSync(path.join(pool, 'notiz.txt'), 'utf8')).toBe('hier geändert');
      expect(fs.lstatSync(share).isSymbolicLink()).toBe(true);
    });

    it('refuses a place the rule does not take', async () => {
      const service = makeService();
      await service.states(refOf());
      fs.rmSync(source, { recursive: true });
      writeFiles(sharesRoot, { 'Dokumente': 'jetzt eine Datei' });
      const restorePreview = vi.spyOn(restic, 'restorePreview');
      await expect(service.preview(refOf(), stateId, [])).rejects.toMatchObject({ code: 'restore_place_not_allowed' });
      await expect(service.preview(refOf(), stateId, [])).rejects.toBeInstanceOf(DestinationError);
      expect(restorePreview).not.toHaveBeenCalled();
    });

    it('lists former folders of this host and refuses a former folder without states', async () => {
      const old = path.join(sharesRoot, 'ub-test');
      writeFiles(old, { 'o.txt': 'o' });
      backupAt(target, 'alt-1', [old], '2026-11-01 03:00:00');
      backupAt(target, 'fremd-1', [old], '2026-11-01 03:00:00', 'anderer-server');
      const service = makeService();
      expect(await service.former(target.id)).toEqual([{ itemId: 'alt-1', name: 'ub-test', path: old, states: 1 }]);
      expect(await service.former('kein-ziel')).toBeNull();
      const formerRef = folderRef({ items, pairs, targets }, target.id, 'alt-1')!;
      expect(formerRef.kind).toBe('former');
      const states = await service.states(formerRef);
      expect(states).toHaveLength(1);
      expect(states[0]).toMatchObject({ newest: true, leavesSoon: false });
      expect(await service.nameOf(formerRef)).toBe('ub-test');
      expect(await service.nameOf(refOf())).toBe('Dokumente');
      expect(service.cachedCount(target.id, 'alt-1')).toBe(1);
      // Only states of another server: no former folder of this one.
      await expect(service.states(folderRef({ items, pairs, targets }, target.id, 'fremd-1')!)).rejects.toBeInstanceOf(StateNotFoundError);
      await expect(service.states(folderRef({ items, pairs, targets }, target.id, 'nie-da')!)).rejects.toBeInstanceOf(StateNotFoundError);
      expect(await service.nameOf(folderRef({ items, pairs, targets }, target.id, 'nie-da')!)).toBeNull();
    });

    it('with statesHost the host of the states is its value', async () => {
      const old = path.join(sharesRoot, 'ub-test');
      writeFiles(old, { 'o.txt': 'o' });
      backupAt(target, 'alt-1', [old], '2026-11-01 03:00:00');
      backupAt(target, 'fremd-1', [old], '2026-11-01 03:00:00', 'Alter-Server');
      // Design 2.6: after a connect the states of the old server's name are this server's own.
      const service = makeService({ statesHost: () => 'Alter-Server' });
      expect(service.hostName()).toBe('Alter-Server');
      expect(await service.former(target.id)).toEqual([{ itemId: 'fremd-1', name: 'ub-test', path: old, states: 1 }]);
      expect(await service.states(folderRef({ items, pairs, targets }, target.id, 'fremd-1')!)).toHaveLength(1);
      await expect(service.states(folderRef({ items, pairs, targets }, target.id, 'alt-1')!)).rejects.toBeInstanceOf(StateNotFoundError);
    });
  });
  // A container (Design 10): a state of three paths (a folder, a file, the description in memory) under kind-docker; a
  // folder of the same name has states of its own in the same target.
  describe('a container and a folder of one name, in one target', () => {
    let container: Item;
    let folderNamed: Item;
    let appDir: string;
    let confFile: string;
    let metaDir: string;
    let metaPrefix: string;
    let containerState: string;

    beforeAll(async () => {
      await makeWorld();
      const appdata = path.join(tmp, 'mnt', 'user', 'appdata');
      appDir = path.join(appdata, 'nextcloud');
      confFile = path.join(appdata, 'nextcloud.conf');
      metaPrefix = path.join(tmp, 'shm', 'container') + path.sep;
      metaDir = path.join(metaPrefix, 'nextcloud');
      writeFiles(appDir, { 'a.txt': 'aaa', 'daten/b.txt': 'bbb' });
      writeFiles(appdata, { 'nextcloud.conf': 'conf' });
      writeFiles(metaDir, { 'container.json': '{}' });
      // The container: an item the app made as a folder, turned into one of kind docker.
      const dummy = path.join(sharesRoot, 'dummy');
      fs.mkdirSync(dummy);
      container = items.addFolder(dummy, [], [target.id]);
      db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'nextcloud' where id = ?").run(container.id);
      container = items.get(container.id)!;
      pairs.ensure(container.id, target.id);
      // A folder with the same name.
      folderNamed = items.addFolder(path.join(sharesRoot, 'nextcloud'), [], [target.id]);
      pairs.ensure(folderNamed.id, target.id);
      writeFiles(path.join(sharesRoot, 'nextcloud'), { 'f.txt': 'f' });
      backupAt(target, folderNamed.id, [path.join(sharesRoot, 'nextcloud')], '2026-11-02 03:00:00');
      resticRaw(['backup', '--json', `--repo=${target.location}`, `--host=${HOST}`, '--tag=kind-docker', `--tag=item-${container.id}`,
        '--time=2026-11-03 03:00:00', '--', appDir, confFile, metaDir]);
    }, 60_000);
    afterAll(dropWorld);

    const containerRef = (): FolderRef => folderRef({ items, pairs, targets }, target.id, container.id)!;
    const folderRefOf = (): FolderRef => folderRef({ items, pairs, targets }, target.id, folderNamed.id)!;

    it('lists containers with states after the folders, container: true', () => {
      const rows = restoreFolders({ items, pairs, targets });
      const names = rows.map((row) => row.name);
      expect(names.indexOf('nextcloud')).toBeLessThan(names.lastIndexOf('nextcloud'));
      expect(rows.filter((row) => row.container === true).map((row) => ({ id: row.itemId, path: row.path }))).toEqual([{ id: container.id, path: '' }]);
      expect(rows.find((row) => row.itemId === folderNamed.id)?.container).toBeUndefined();
      expect(areaOfRef(containerRef())).toBe('docker');
    });

    it('a folder and a container both named nextcloud stay apart', async () => {
      const service = makeService({ metaPrefix });
      const ofContainer = await service.states(containerRef());
      const ofFolder = await service.states(folderRefOf());
      expect(ofContainer).toHaveLength(1);
      expect(ofFolder).toHaveLength(1);
      expect(ofContainer[0]!.id).not.toBe(ofFolder[0]!.id);
      containerState = ofContainer[0]!.id;
      // The folder's own state has one path and reads without a root; the container's needs one.
      await expect(service.entries(folderRefOf(), ofFolder[0]!.id, '/', 0, undefined, path.join(sharesRoot, 'nextcloud'))).rejects.toBeInstanceOf(StateRootError);
      await expect(service.entries(containerRef(), containerState, '/', 0)).rejects.toBeInstanceOf(StateRootError);
      // A state of one is not found under the other.
      await expect(service.entries(folderRefOf(), containerState, '/', 0)).rejects.toBeInstanceOf(StateNotFoundError);
    });

    it('roots lists each saved path and the meta folder with kind and type', async () => {
      const service = makeService({ metaPrefix });
      const states = await service.states(containerRef());
      expect(await service.roots(containerRef(), states[0]!.id)).toEqual({
        roots: expect.arrayContaining([
          { path: appDir, kind: 'path', type: 'dir' },
          { path: confFile, kind: 'path', type: 'file' },
          { path: metaDir, kind: 'meta', type: 'dir' },
        ]),
      });
      const { roots } = await service.roots(containerRef(), states[0]!.id);
      expect(roots).toHaveLength(3);
      expect(roots[2]!.kind).toBe('meta');
      await expect(service.roots(folderRefOf(), states[0]!.id)).rejects.toBeInstanceOf(StateRootError);
    });

    it('entries under a root read the tree at the root\'s full path, and a root outside the paths is refused', async () => {
      const service = makeService({ metaPrefix });
      const states = await service.states(containerRef());
      const page = await service.entries(containerRef(), states[0]!.id, '/', 0, undefined, appDir);
      expect(page.entries.map((entry) => entry.name).sort()).toEqual(['a.txt', 'daten']);
      expect((await service.entries(containerRef(), states[0]!.id, '/daten', 0, undefined, appDir)).entries.map((entry) => entry.name)).toEqual(['b.txt']);
      await expect(service.entries(containerRef(), states[0]!.id, '/', 0, undefined, path.join(tmp, 'anderswo'))).rejects.toBeInstanceOf(StateRootError);
      expect((await service.search(containerRef(), states[0]!.id, 'b.txt', undefined, appDir)).matches.map((one) => one.path)).toEqual(['/daten/b.txt']);
    });

    it('the old place of a container path is under dataRoot; the meta folder and a file are no place', async () => {
      const service = makeService({ metaPrefix });
      const states = await service.states(containerRef());
      const id = states[0]!.id;
      expect(await service.rootKind(containerRef(), id, appDir)).toBe('dir');
      expect(await service.rootKind(containerRef(), id, confFile)).toBe('file');
      expect(await service.rootKind(containerRef(), id, metaDir)).toBe('meta');
      const preview = await service.preview(containerRef(), id, [], undefined, appDir);
      expect(preview).toMatchObject({ place: appDir, placeMissing: false, previewFailed: false });
      // Outside dataRoot (the meta folder is in memory, not below it): refused.
      await expect(service.preview(containerRef(), id, [], undefined, metaDir)).rejects.toMatchObject({ code: 'restore_place_not_allowed' });
    });

    it('downloads a root: the folder as a ZIP named after it, a single file as itself, read at "/"', async () => {
      const service = makeService({ metaPrefix });
      const id = (await service.states(containerRef()))[0]!.id;
      const zip = await service.openDownload(containerRef(), id, '/', new AbortController().signal, 'as-is', appDir);
      expect(zip).toMatchObject({ name: 'nextcloud.zip', zip: true });
      await readAll(zip.call);
      zip.lease.leave();
      const file = await service.openDownload(containerRef(), id, '/', new AbortController().signal, 'as-is', confFile);
      expect(file).toMatchObject({ name: 'nextcloud.conf', zip: false });
      expect((await readAll(file.call)).toString()).toBe('conf');
      file.lease.leave();
    });

    // The row of the container goes with „Backups behalten“: its states stay (P46). The last tests of this block.
    it('former lists removed folders and removed containers, containers marked', async () => {
      items.remove(container.id);
      items.remove(folderNamed.id);
      const service = makeService({ metaPrefix });
      expect(await service.former(target.id)).toEqual(expect.arrayContaining([
        { itemId: container.id, name: 'nextcloud', path: '', states: 1, container: true },
        { itemId: folderNamed.id, name: 'nextcloud', path: path.join(sharesRoot, 'nextcloud'), states: 1 },
      ]));
      const listed = (await service.former(target.id))!.filter((one) => one.itemId === container.id || one.itemId === folderNamed.id);
      expect(listed).toHaveLength(2);
    });

    it("a removed container's states are found with area=docker and not without", async () => {
      const service = makeService({ metaPrefix });
      const removed = folderRef({ items, pairs, targets }, target.id, container.id, 'docker')!;
      expect(removed).toMatchObject({ kind: 'former', area: 'docker' });
      const states = await service.states(removed);
      expect(states.map((state) => state.id)).toEqual([containerState]);
      expect(states[0]).toMatchObject({ newest: true, leavesSoon: false });
      // Asked as a folder: the container's id has no state of that kind.
      await expect(service.states(folderRef({ items, pairs, targets }, target.id, container.id)!)).rejects.toBeInstanceOf(StateNotFoundError);
      expect(await service.nameOf(removed)).toBe('nextcloud');
      expect(await service.nameOf(folderRef({ items, pairs, targets }, target.id, container.id)!)).toBeNull();
      expect(service.cachedCount(target.id, container.id, true)).toBe(1);
      // It reads under a root like a container of the app.
      const page = await service.entries(removed, containerState, '/', 0, undefined, appDir);
      expect(page.entries.map((entry) => entry.name).sort()).toEqual(['a.txt', 'daten']);
      await expect(service.entries(removed, containerState, '/', 0)).rejects.toBeInstanceOf(StateRootError);
    });
  });

  // A VM (Etappe 5, Design 9): its state holds the disk files and the folder in memory (description, NVRAM, TPM state,
  // manifest, snapshots); the top level shows the disks and three small files only.
  describe('a VM', () => {
    let vm: Item;
    let bare: Item;
    let vmPrefix: string;
    let diskFile: string;
    let metaDir: string;
    let vmState: string;
    const UUID = '5a8b3c1e-0f7d-4b2a-9c61-7e2d4f8a1b30';
    const BARE_UUID = '6b9c4d2f-1a8e-4c3b-8d72-8f3e5a9b2c41';

    beforeAll(async () => {
      await makeWorld();
      vmPrefix = path.join(tmp, 'shm', 'vm') + path.sep;
      diskFile = path.join(tmp, 'mnt', 'user', 'domains', 'Windows 11', 'vdisk1.img');
      metaDir = path.join(vmPrefix, UUID);
      writeFiles(path.dirname(diskFile), { 'vdisk1.img': 'DISK' });
      writeFiles(metaDir, {
        'vm.xml': '<domain>ub-test-geheim-1</domain>', 'nvram.fd': 'UB-TEST-NVRAM-GEHEIM', 'tpm/tpm2-00.permall': 'UB-TEST-TPM-GEHEIM',
        'manifest.json': '{}', 'snapshots/1.xml': '<s/>',
      });
      const bareMeta = path.join(vmPrefix, BARE_UUID);
      writeFiles(bareMeta, { 'vm.xml': '<domain/>', 'manifest.json': '{}' });
      const dummy = path.join(sharesRoot, 'dummy');
      fs.mkdirSync(dummy);
      vm = items.addFolder(dummy, [], [target.id]);
      db.prepare("update items set kind = 'vms', ref = ?, name = 'Windows 11' where id = ?").run(UUID, vm.id);
      vm = items.get(vm.id)!;
      pairs.ensure(vm.id, target.id);
      const dummy2 = path.join(sharesRoot, 'dummy2');
      fs.mkdirSync(dummy2);
      bare = items.addFolder(dummy2, [], [target.id]);
      db.prepare("update items set kind = 'vms', ref = ?, name = 'Ubuntu Server' where id = ?").run(BARE_UUID, bare.id);
      bare = items.get(bare.id)!;
      pairs.ensure(bare.id, target.id);
      resticRaw(['backup', '--json', `--repo=${target.location}`, `--host=${HOST}`, '--tag=kind-vm', `--tag=item-${vm.id}`,
        '--time=2026-11-04 03:00:00', '--', diskFile, metaDir]);
      resticRaw(['backup', '--json', `--repo=${target.location}`, `--host=${HOST}`, '--tag=kind-vm', `--tag=item-${bare.id}`,
        '--time=2026-11-04 04:00:00', '--', bareMeta]);
    }, 60_000);
    afterAll(dropWorld);

    const vmRef = (it: Item = vm): FolderRef => folderRef({ items, pairs, targets }, target.id, it.id)!;
    const make = (): RestoreService => makeService({ vmMetaPrefix: vmPrefix });

    it('folders lists VMs with vm true and their targets', () => {
      const row = restoreFolders({ items, pairs, targets }).find((one) => one.itemId === vm.id);
      expect(row).toMatchObject({ name: 'Windows 11', path: '', vm: true, targets: [{ id: target.id, ticked: true }] });
      expect(row?.container).toBeUndefined();
      expect(areaOfRef(vmRef())).toBe('vms');
    });

    it('roots of a VM state: disks, description, nvram, tpm; no manifest, no snapshots', async () => {
      const service = make();
      const states = await service.states(vmRef());
      expect(states).toHaveLength(1);
      vmState = states[0]!.id;
      expect((await service.roots(vmRef(), vmState)).roots).toEqual([
        { path: diskFile, kind: 'vm_disk', type: 'file' },
        { path: `${metaDir}/vm.xml`, kind: 'vm_description', type: 'file' },
        { path: `${metaDir}/nvram.fd`, kind: 'vm_nvram', type: 'file' },
        { path: `${metaDir}/tpm`, kind: 'vm_tpm', type: 'dir' },
      ]);
    });

    it('a state without tpm has no tpm root', async () => {
      const service = make();
      const states = await service.states(vmRef(bare));
      expect((await service.roots(vmRef(bare), states[0]!.id)).roots).toEqual([
        { path: `${path.join(vmPrefix, BARE_UUID)}/vm.xml`, kind: 'vm_description', type: 'file' },
      ]);
    });

    it('a root is a disk file or one of the three small files; the folder, the manifest and snapshots are refused', async () => {
      const service = make();
      expect(await service.rootKind(vmRef(), vmState, diskFile)).toBe('disk');
      expect(await service.rootKind(vmRef(), vmState, `${metaDir}/vm.xml`)).toBe('file');
      expect(await service.rootKind(vmRef(), vmState, `${metaDir}/tpm`)).toBe('dir');
      for (const root of [metaDir, `${metaDir}/manifest.json`, `${metaDir}/snapshots`, path.join(tmp, 'anderswo')]) {
        await expect(service.rootKind(vmRef(), vmState, root)).rejects.toBeInstanceOf(StateRootError);
      }
      await expect(service.entries(vmRef(), vmState, '/', 0)).rejects.toBeInstanceOf(StateRootError);
      const page = await service.entries(vmRef(), vmState, '/', 0, undefined, `${metaDir}/tpm`);
      expect(page.entries.map((entry) => entry.name)).toEqual(['tpm2-00.permall']);
    });

    it('downloads the description as a file', async () => {
      const service = make();
      const opened = await service.openDownload(vmRef(), vmState, '/', new AbortController().signal, 'as-is', `${metaDir}/vm.xml`);
      expect(opened).toMatchObject({ name: 'vm.xml', zip: false });
      expect((await readAll(opened.call)).toString()).toBe('<domain>ub-test-geheim-1</domain>');
      opened.lease.leave();
    });

    it('former lists removed VMs from kind-vm, named after the folder of the first disk', async () => {
      items.remove(vm.id);
      items.remove(bare.id);
      const service = make();
      const listed = (await service.former(target.id))!.filter((one) => one.vm === true);
      expect(listed).toEqual(expect.arrayContaining([
        { itemId: vm.id, name: 'Windows 11', path: '', states: 1, vm: true },
        { itemId: bare.id, name: BARE_UUID, path: '', states: 1, vm: true },
      ]));
      const removed = folderRef({ items, pairs, targets }, target.id, vm.id, 'vms')!;
      expect(removed).toMatchObject({ kind: 'former', area: 'vms' });
      expect((await service.states(removed)).map((state) => state.id)).toEqual([vmState]);
      expect(await service.nameOf(removed)).toBe('Windows 11');
      expect(service.cachedCount(target.id, vm.id, 'vms')).toBe(1);
      expect((await service.roots(removed, vmState)).roots).toHaveLength(4);
      await expect(service.states(folderRef({ items, pairs, targets }, target.id, vm.id)!)).rejects.toBeInstanceOf(StateNotFoundError);
    });
  });

  // „Ganze VM zurückspielen" (task 24): the service's check of a whole VM — the target first, then the state's manifest
  // (real restic), then libvirt (the stand-in) and the places. It writes nothing and names no password.
  describe('the check of a whole VM', () => {
    const U = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const NAME = 'Test VM';
    const SECRET = 'ub-test-geheim-1';
    let vms: VmStore;
    let fake: FakeVm;
    let disk: string;
    let metaRoot: string;
    let vmItem: Item;
    let vmState: string;
    /** Every call into libvirt, reads included (FakeVm.calls lists only the changing ones). */
    let engineCalls: string[];

    const xmlOf = (file: string): string => `<domain type='kvm'>
  <name>${NAME}</name>
  <uuid>${U}</uuid>
  <os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='raw'/>
      <source file='${file}'/>
      <target dev='hdc' bus='virtio'/>
    </disk>
    <graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/>
  </devices>
</domain>
`;

    beforeAll(async () => {
      await makeWorld();
      const dataRoot = path.join(tmp, 'mnt');
      metaRoot = path.join(tmp, 'shm');
      disk = path.join(dataRoot, 'cache', 'domains', NAME, 'vdisk1.img');
      writeFiles(path.dirname(disk), { 'vdisk1.img': 'die platte im stand' });
      const settings = new SettingsStore(db);
      vms = new VmStore(db, items, new AreaStore(db), settings);
      vmItem = vms.ensureItem(U, NAME);
      pairs.ensure(vmItem.id, target.id);
      vms.setShutdownWait(vmItem.id, 120);
      const manifest: VmManifest = {
        version: 1, app: 'test', createdAt: '2026-12-04T10:00:00.000Z', name: NAME, uuid: U, autostart: false, wasRunning: true,
        disks: [{ target: 'hdc', path: disk, format: 'raw', chain: [{ path: disk, format: 'raw', sizeBytes: 19, allocatedBytes: null, virtualBytes: null }] }],
        smallFiles: [], tpm: null, snapshots: [],
      };
      const metaDir = path.join(metaRoot, 'vm', U);
      writeFiles(metaDir, { [MANIFEST_FILE]: serializeManifest(manifest), 'vm.xml': xmlOf(disk) });
      vmState = (await restic.backup(repoOf(target), {
        paths: [disk, metaDir], excludes: [], tags: ['kind-vm', `item-${vmItem.id}`, 'name-Test-VM'], host: HOST,
      })).snapshotId;
      fs.rmSync(path.join(metaRoot, 'vm'), { recursive: true });
    }, 60_000);
    afterAll(dropWorld);

    beforeEach(() => {
      fake = new FakeVm({ vms: [{ uuid: U, name: NAME, state: 'running', xml: xmlOf(disk) }], serverRoot: path.join(tmp, 'server') });
      engineCalls = [];
    });

    /** The VM's folder as „Wiederherstellen" reaches it: its row while there is one, else the removed one (area vms). */
    const vmRefNow = (): FolderRef => (items.get(vmItem.id) === null
      ? folderRef({ items, pairs, targets }, target.id, vmItem.id, 'vms')!
      : refOf(target, vmItem));

    /** The service as main.ts wires it, with libvirt counted call by call. */
    function make(): RestoreService {
      const engine = new Proxy(fake, {
        get(object, key, receiver) {
          const value: unknown = Reflect.get(object, key, receiver);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            engineCalls.push(String(key));
            return (value as (...a: unknown[]) => unknown).apply(object, args);
          };
        },
      });
      return new RestoreService({
        items, pairs, targets, restic, targetService, gate, events, sharesRoot, dataRoot: path.join(tmp, 'mnt'),
        serverName: SERVER, vmMetaPrefix: path.join(metaRoot, 'vm') + path.sep, previews, now: () => clock,
        vm: {
          check: { engine, dataRoot: path.join(tmp, 'mnt'), metaRoot, limits: LIMITS, statfs: async () => ({ bavail: 10 * 1024 ** 4, bsize: 1 }) },
          vms,
        },
      });
    }

    it('vm whole check of a row and of a removed VM', async () => {
      const service = make();
      const check = await service.vmWholeCheck(refOf(target, vmItem), vmState);
      expect(check).toMatchObject({
        name: NAME, uuid: U, vm: 'running', shutdownWaitSeconds: 120, description: 'kept', way: 'beside', refusal: null,
        files: [{ path: disk, existsNow: true }],
      });
      expect(JSON.stringify(check)).not.toContain(SECRET);
      // Removed with „Backups behalten" and gone from libvirt: the description comes from the state, the wait is the default.
      items.remove(vmItem.id);
      fake.set(U, 'gone');
      const removed = folderRef({ items, pairs, targets }, target.id, vmItem.id, 'vms')!;
      expect(removed).toMatchObject({ kind: 'former', area: 'vms' });
      const gone = await service.vmWholeCheck(removed, vmState);
      expect(gone).toMatchObject({
        name: NAME, uuid: U, vm: 'gone', shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S, description: 'restored', refusal: null,
        files: [{ path: disk }],
      });
      expect(JSON.stringify(gone)).not.toContain(SECRET);
      // Nothing was changed in libvirt: only reads.
      expect(fake.calls).toEqual([]);
    });

    it('F24-2: an order of the same VM waiting or working: busy before libvirt, restic\'s dumps or the drives are asked', async () => {
      const service = make();
      const dumps = vi.spyOn(restic, 'dump');
      const asked: string[] = [];
      const check = await service.vmWholeCheck(vmRefNow(), vmState, undefined, (uuid) => {
        asked.push(uuid);
        return true;
      });
      expect(asked).toEqual([U]);
      expect(check).toMatchObject({ name: NAME, uuid: U, files: [], way: null, freeBytes: null, neededBytes: 0, refusal: { reason: 'busy' } });
      expect(engineCalls).toEqual([]);
      expect(dumps).not.toHaveBeenCalled();
      dumps.mockRestore();
      // Not busy: the check as before.
      expect(await service.vmWholeCheck(vmRefNow(), vmState, undefined, () => false)).toMatchObject({ uuid: U, refusal: null });
    });

    it('target unreachable is answered before libvirt is asked', async () => {
      targetService.checkShared.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      const service = make();
      await expect(service.vmWholeCheck(vmRefNow(), vmState)).rejects.toBeInstanceOf(TargetUnreachableError);
      expect(engineCalls).toEqual([]);
    });

    it('not a VM: not_found, without asking libvirt; a state that is not there is not_found', async () => {
      const service = make();
      await expect(service.vmWholeCheck(refOf(), stateId)).rejects.toBeInstanceOf(StateNotFoundError);
      await expect(service.vmWholeCheck(vmRefNow(), 'ab'.repeat(32))).rejects.toBeInstanceOf(StateNotFoundError);
      expect(engineCalls).toEqual([]);
    });

    it('without libvirt wired the check refuses with libvirt no_client', async () => {
      const service = makeService({ vmMetaPrefix: path.join(metaRoot, 'vm') + path.sep });
      expect(await service.vmWholeCheck(vmRefNow(), vmState)).toMatchObject({
        name: NAME, uuid: U, vm: 'gone', files: [], way: null, refusal: { reason: 'libvirt', access: 'no_client' },
      });
    });
  });

  // „Ganzen Container zurückspielen“ (4d, P47): the check reads the state at the target, the places on the disk and
  // Docker's list, and writes nothing. A state of nextcloud: a folder, a file and the description (with a secret and
  // the template) in memory; Docker is the stand-in.
  describe('the check of a whole container', () => {
    let container: Item;
    let appDir: string;
    let confFile: string;
    let metaPrefix: string;
    let metaDir: string;
    let templatesDir: string;
    let containers: ContainerStore;
    let stoppedUnits: StoppedUnitStore;
    let fake: FakeDocker;
    let catalog: DockerCatalog;
    let stateWhole: string;
    let stateMetaOnly: string;
    /** What the check of the free space answers; null: the real one. */
    let free: { bavail: number; bsize: number } | null;

    const SECRET = 'ub-test-geheim-1';

    /** JJJJ-MM-TT-HHMM of the service's clock, in local time (P49). */
    function stamp(): string {
      const at = new Date(clock);
      const two = (n: number) => String(n).padStart(2, '0');
      return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}`;
    }

    beforeAll(async () => {
      await makeWorld();
      const appdata = path.join(tmp, 'mnt', 'user', 'appdata');
      appDir = path.join(appdata, 'nextcloud');
      confFile = path.join(appdata, 'nextcloud.conf');
      metaPrefix = path.join(tmp, 'shm', 'container') + path.sep;
      metaDir = path.join(metaPrefix, 'nextcloud');
      templatesDir = path.join(tmp, 'templates-user');
      fs.mkdirSync(templatesDir, { recursive: true });
      writeFiles(appDir, { 'a.txt': 'aaa', 'daten/b.txt': 'bbbb' });
      writeFiles(appdata, { 'nextcloud.conf': 'conf!' });
      const description = {
        Id: 'a'.repeat(64), Name: '/nextcloud',
        Config: { Image: 'nextcloud:28', Env: [`NEXTCLOUD_ADMIN_PASSWORD=${SECRET}`, 'MYSQL_HOST=mariadb'], Cmd: ['--geheim', SECRET] },
        HostConfig: { Binds: [`${appDir}:/var/www/html`] },
      };
      writeFiles(metaDir, {
        'container.json': JSON.stringify(description),
        'unraid-vorlage.xml': `<Container><Name>nextcloud</Name><Config Name="Pass">${SECRET}</Config></Container>`,
      });
      containers = new ContainerStore(db);
      stoppedUnits = new StoppedUnitStore(db);
      container = containers.ensureItem('nextcloud');
      pairs.ensure(container.id, target.id);
      resticRaw(['backup', '--json', `--repo=${target.location}`, `--host=${HOST}`, '--tag=kind-docker', `--tag=item-${container.id}`,
        '--time=2026-11-03 03:00:00', '--', appDir, confFile, metaDir]);
      resticRaw(['backup', '--json', `--repo=${target.location}`, `--host=${HOST}`, '--tag=kind-docker', `--tag=item-${container.id}`,
        '--time=2026-11-02 03:00:00', '--', metaDir]);
      const service = makeService({ metaPrefix });
      const states = await service.states(refOf(target, container));
      stateWhole = states[0]!.id;
      stateMetaOnly = states[1]!.id;
    }, 60_000);
    afterAll(dropWorld);

    beforeEach(() => {
      free = null;
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud', image: 'nextcloud:28', mounts: [{ type: 'bind', source: appDir, destination: '/var/www/html', rw: true }] },
          { name: 'mariadb', image: 'mariadb:11' },
          // A file manager with the whole share: holds the place, uses no part of it alone.
          { name: 'dateimanager', mounts: [{ type: 'bind', source: path.join(tmp, 'mnt', 'user'), destination: '/data', rw: true }] },
        ],
        ownName: 'unraid-backup',
      });
      catalog = new DockerCatalog({ engine: fake, containers, items, dataRoot: path.join(tmp, 'mnt'), templatesDir, marked: () => [path.join(tmp, 'config')], pathWaitMs: 50 });
    });

    /** One service per test (its caches spare restic calls); the catalog is the test's latest. */
    let made: { with: RestoreService; without: RestoreService } | null = null;
    beforeEach(() => {
      made = null;
    });
    function wholeService(over: { docker?: null } = {}): RestoreService {
      const make = (docker: boolean): RestoreService => new RestoreService({
        items, pairs, targets, restic, targetService, gate, events, sharesRoot, dataRoot: path.join(tmp, 'mnt'),
        serverName: SERVER, metaPrefix, previews, now: () => clock,
        docker: docker ? { get catalog() { return catalog; }, containers, stoppedUnits } : undefined, templatesDir,
        marked: () => [path.join(tmp, 'config')],
        statfs: async (dir) => free ?? fs.promises.statfs(dir),
      });
      made ??= { with: make(true), without: make(false) };
      return over.docker === null ? made.without : made.with;
    }

    const ref = (): FolderRef => refOf(target, container);
    const signal = () => new AbortController().signal;

    it('check lists the paths of the state without the meta folder, with sizes, aside names and space', async () => {
      const check = await wholeService().wholeCheck(ref(), stateWhole, signal());
      expect(check).toEqual({
        name: 'nextcloud', stateTime: expect.any(String), container: 'running', group: [], image: 'nextcloud:28',
        templateMissing: true, refusal: null,
        paths: [
          { path: appDir, type: 'dir', now: 'dir', sizeBytes: 7, aside: `${appDir}.alt-${stamp()}`, freeBytes: expect.any(Number), space: 'enough' },
          { path: confFile, type: 'file', now: 'file', sizeBytes: 5, aside: `${confFile}.alt-${stamp()}`, freeBytes: expect.any(Number), space: 'enough' },
        ],
      });
      // A name that is taken gets „ 2"; a path that is not there today gets none; too little space is short.
      fs.mkdirSync(`${appDir}.alt-${stamp()}`);
      fs.renameSync(confFile, `${confFile}.weg`);
      free = { bavail: 6, bsize: 1 };
      try {
        const again = await wholeService().wholeCheck(ref(), stateWhole, signal());
        expect(again.paths).toEqual([
          { path: appDir, type: 'dir', now: 'dir', sizeBytes: 7, aside: `${appDir}.alt-${stamp()} 2`, freeBytes: 6, space: 'short' },
          { path: confFile, type: 'file', now: 'missing', sizeBytes: 5, aside: null, freeBytes: 6, space: 'enough' },
        ]);
        // A template under the name Unraid gives it: nothing is missing.
        fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), '<Container><Name>nextcloud</Name></Container>');
        expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).templateMissing).toBe(false);
        // The group of the container, in the order of stopping, without it.
        containers.setNeedsByName('nextcloud', ['mariadb']);
        expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).group).toEqual(['mariadb']);
      } finally {
        fs.rmSync(path.join(templatesDir, 'my-nextcloud.xml'), { force: true });
        containers.setNeedsByName('nextcloud', []);
        fs.rmdirSync(`${appDir}.alt-${stamp()}`);
        fs.renameSync(`${confFile}.weg`, confFile);
      }
      // Writes nothing: no row, no journal, no other name below appdata.
      expect(containers.setAsideOf(container.id)).toEqual([]);
      expect(fs.readdirSync(path.dirname(appDir)).sort()).toEqual(['nextcloud', 'nextcloud.conf']);
    });

    it('check of a removed entry is not_found', async () => {
      const service = wholeService();
      // A folder of the app is no container; a removed entry has no group, no row and no name of its own (P45).
      await expect(service.wholeCheck(refOf(), stateId, signal())).rejects.toBeInstanceOf(StateNotFoundError);
      await expect(service.wholeCheck(folderRef({ items, pairs, targets }, target.id, 'nie-da', 'docker')!, stateWhole, signal()))
        .rejects.toBeInstanceOf(StateNotFoundError);
      // A state the container does not have.
      await expect(service.wholeCheck(ref(), stateId, signal())).rejects.toBeInstanceOf(StateNotFoundError);
    });

    it('check: docker unreachable, paused, link at a place → refusal', async () => {
      // A state with only the description: nothing to play back, before anything else is asked.
      fake.setAccess('unreachable');
      expect((await wholeService().wholeCheck(ref(), stateMetaOnly, signal())).refusal).toEqual({ reason: 'no_paths' });
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'docker' });
      expect((await wholeService({ docker: null }).wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'docker' });
      fake.setAccess('own_unknown');
      catalog.dropCache();
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'docker' });
      fake.setAccess('ok');
      catalog.dropCache();
      fake.pause('nextcloud');
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'paused', by: 'nextcloud' });
      // A member of its group paused: the group could not be stopped as a whole. The refusal names the paused one (I6).
      fake.startOutside('nextcloud');
      fake.pause('mariadb');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      catalog.dropCache();
      try {
        expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'paused', by: 'mariadb' });
      } finally {
        containers.setNeedsByName('nextcloud', []);
      }
      fake.startOutside('mariadb');
      catalog.dropCache();
      // A link at a place.
      const real = path.join(tmp, 'mnt', 'user', 'woanders');
      fs.renameSync(appDir, real);
      fs.symlinkSync(real, appDir, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const linked = await wholeService().wholeCheck(ref(), stateWhole, signal());
        expect(linked.refusal).toEqual({ reason: 'place', path: appDir });
        expect(linked.paths).toEqual([]);
      } finally {
        fs.rmSync(appDir, { recursive: false, force: true });
        fs.renameSync(real, appDir);
      }
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toBeNull();
    });

    it('check: a container outside the group with a bind source inside a place is refused; one that holds the place is not', async () => {
      fake = new FakeDocker({
        containers: [
          { name: 'nextcloud', mounts: [{ type: 'bind', source: appDir, destination: '/var/www/html', rw: true }] },
          { name: 'mariadb' },
          { name: 'dateimanager', mounts: [{ type: 'bind', source: path.join(tmp, 'mnt', 'user'), destination: '/data', rw: true }] },
          { name: 'sicherung', mounts: [{ type: 'bind', source: path.join(appDir, 'daten'), destination: '/daten', rw: false }] },
        ],
      });
      catalog = new DockerCatalog({ engine: fake, containers, items, dataRoot: path.join(tmp, 'mnt'), templatesDir, marked: () => [], pathWaitMs: 50 });
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'place', path: appDir });
      // In the group of the container it is stopped with it: no refusal.
      containers.setNeedsByName('sicherung', ['nextcloud']);
      try {
        expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toBeNull();
      } finally {
        containers.setNeedsByName('sicherung', []);
      }
      // Its source equal to a place refuses too.
      fake.remove('sicherung');
      catalog = new DockerCatalog({ engine: new FakeDocker({
        containers: [{ name: 'nextcloud' }, { name: 'leser', mounts: [{ type: 'bind', source: confFile, destination: '/c', rw: false }] }],
      }), containers, items, dataRoot: path.join(tmp, 'mnt'), templatesDir, marked: () => [], pathWaitMs: 50 });
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'place', path: confFile });
    });

    // The check refuses what the run refuses (rulings on the reviews of tasks 14 and 15; containersAtPlaces and wasLive
    // shared): the run's own tests are „an off container outside the group at a place", „the container off before the
    // run and a running member of its group at a place" and „a container outside the group on another way to the share"
    // in runs/restore-run.test.ts.
    it('check refuses as the run: an off outsider, a live member with the container off, another way to the share', async () => {
      const withDocker = (inits: FakeContainerInit[]) => {
        fake = new FakeDocker({ containers: inits });
        catalog = new DockerCatalog({ engine: fake, containers, items, dataRoot: path.join(tmp, 'mnt'), templatesDir, marked: () => [], pathWaitMs: 50 });
      };
      const refusal = async () => (await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal;
      const inside = path.join(appDir, 'daten');
      // (1) A container outside the group, off, with its data inside a place.
      withDocker([{ name: 'nextcloud' }, { name: 'sicherung', state: 'exited', mounts: [{ type: 'bind', source: inside, destination: '/d', rw: true }] }]);
      expect(await refusal()).toEqual({ reason: 'place', path: appDir });
      // (2) The container off (not on the crash list): its group is not stopped, so a running member at a place refuses.
      containers.setNeedsByName('nextcloud', ['mariadb']);
      try {
        withDocker([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', mounts: [{ type: 'bind', source: inside, destination: '/d', rw: true }] }]);
        expect(await refusal()).toEqual({ reason: 'place', path: appDir });
        // An off member is at rest.
        withDocker([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', state: 'exited', mounts: [{ type: 'bind', source: inside, destination: '/d', rw: true }] }]);
        expect(await refusal()).toBeNull();
        // The container live (running, or off with an entry on the crash list): the group is stopped with it.
        withDocker([{ name: 'nextcloud' }, { name: 'mariadb', mounts: [{ type: 'bind', source: inside, destination: '/d', rw: true }] }]);
        expect(await refusal()).toBeNull();
        withDocker([{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb', mounts: [{ type: 'bind', source: inside, destination: '/d', rw: true }] }]);
        const unitId = (await fake.list()).find((one) => one.name === 'nextcloud')!.id;
        stoppedUnits.add({ kind: 'container', unitId, name: 'nextcloud', itemId: container.id, runId: 'lauf-alt', purpose: 'backup' });
        try {
          expect(await refusal()).toBeNull();
        } finally {
          stoppedUnits.remove('container', unitId);
        }
      } finally {
        containers.setNeedsByName('nextcloud', []);
      }
      // (3) Another way to the same share: /mnt/cache/appdata/nextcloud/daten uses /mnt/user/appdata/nextcloud.
      const otherWay = path.join(tmp, 'mnt', 'cache', 'appdata', 'nextcloud', 'daten');
      withDocker([{ name: 'nextcloud' }, { name: 'leser', mounts: [{ type: 'bind', source: otherWay, destination: '/d', rw: false }] }]);
      expect(await refusal()).toEqual({ reason: 'place', path: appDir });
    });

    // I3 of the whole-branch review: „läuft" is the run's own notion (wasLive), so the dialog promises what the run does.
    it('check tells the container as the run does: off on the crash list is running, off without it is stopped', async () => {
      fake = new FakeDocker({ containers: [{ name: 'nextcloud', state: 'exited' }, { name: 'mariadb' }] });
      catalog = new DockerCatalog({ engine: fake, containers, items, dataRoot: path.join(tmp, 'mnt'), templatesDir, marked: () => [], pathWaitMs: 50 });
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).container).toBe('stopped');
      const unitId = (await fake.list()).find((one) => one.name === 'nextcloud')!.id;
      stoppedUnits.add({ kind: 'container', unitId, name: 'nextcloud', itemId: container.id, runId: 'lauf-alt', purpose: 'backup' });
      try {
        const check = await wholeService().wholeCheck(ref(), stateWhole, signal());
        expect(check.container).toBe('running');
        expect(check.refusal).toBeNull();
      } finally {
        stoppedUnits.remove('container', unitId);
      }
    });

    it('check: every aside name up to 99 taken is a refusal of the place', async () => {
      const names = [`${appDir}.alt-${stamp()}`, ...Array.from({ length: 98 }, (_, i) => `${appDir}.alt-${stamp()} ${i + 2}`)];
      for (const name of names) fs.mkdirSync(name);
      try {
        expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).refusal).toEqual({ reason: 'place', path: appDir });
      } finally {
        for (const name of names) fs.rmdirSync(name);
      }
    });

    it('check reads only Config.Image from container.json; nothing else in the answer', async () => {
      const dump = vi.spyOn(restic, 'dump');
      const check = await wholeService().wholeCheck(ref(), stateWhole, signal());
      expect(check.image).toBe('nextcloud:28');
      // Only container.json is read whole, never the template.
      expect(dump.mock.calls.map((call) => call[2])).toEqual([treePathOf(path.join(metaDir, 'container.json'))]);
      const text = JSON.stringify(check);
      for (const word of [SECRET, 'NEXTCLOUD_ADMIN_PASSWORD', 'MYSQL_HOST', '--geheim', '/var/www/html', 'Binds']) expect(text).not.toContain(word);
      // A description without an image, or one that is no JSON: no image, and still nothing of it.
      dump.mockImplementationOnce(() => ({ stream: Readable.from([Buffer.from(`{"Config":{"Env":["X=${SECRET}"]}}`)]), done: Promise.resolve() }));
      expect((await wholeService().wholeCheck(ref(), stateWhole, signal())).image).toBeNull();
      dump.mockImplementationOnce(() => ({ stream: Readable.from([Buffer.from(`kein json ${SECRET}`)]), done: Promise.resolve() }));
      const broken = await wholeService().wholeCheck(ref(), stateWhole, signal());
      expect(broken.image).toBeNull();
      expect(JSON.stringify(broken)).not.toContain(SECRET);
    });
  });
});
