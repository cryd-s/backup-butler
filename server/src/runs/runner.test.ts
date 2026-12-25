import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, RunTrigger, ServerEvent } from '../api-types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { pairView } from '../overview/pairs.ts';
import { writeSkipMarker } from '../fs/paths.ts';
import { LIMITS, limitSignal, limitStruck, testLimits, uploadLimitKib, type Limits, type TargetCall } from '../limits.ts';
import {
  escapeExclude, ResticError, type BackupOutcome, type BackupRequest, type RepoAccess, type ResticClient, type SnapshotInfo,
} from '../restic/client.ts';
import { LegacyAreaStore } from '../store/legacy-areas.test-helper.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item, type SourceState } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { ReadGate } from '../restore/gate.ts';
import { SettingsStore } from '../store/settings.ts';
import {
  ABORT_BY_CHOICE, ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD, CLEAN_UP_HOLD_AFTER_WINDOW_MS, cleanUpHeldBack, GENERAL_EXCLUDES, LOCKS_SUSPECT_SETTING, locksSuspect,
  MAX_UNREADABLE_STEPS_PER_ITEM, runBackup, SHRINK_GUARD_MIN_BYTES, type RunnerDeps,
} from './runner.ts';
import { legacyState, legacySetState } from '../store/legacy-state.test-helper.ts';

type Backup = ResticClient['backup'];

const all: RunScope = { kind: 'all' };
const START = '2026-12-01T10:00:00.000Z';
/** Right after the run began, so the log page shows it working. */
const BEGIN_EVENT: ServerEvent = { type: 'changed', what: 'runs' };
const END_EVENTS: ServerEvent[] = [
  { type: 'run', run: null },
  { type: 'changed', what: 'overview' },
  { type: 'changed', what: 'runs' },
  { type: 'changed', what: 'targets' },
];

function outcome(patch: Partial<BackupOutcome> = {}): BackupOutcome {
  return {
    snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3,
    unreadable: [], complete: true, ...patch,
  };
}

const cancelledError = (): ResticError => new ResticError('backup', 'cancelled', null, '');

/** `n` states as restic lists them. */
const statesOf = (n: number): SnapshotInfo[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(64, '0'), time: START, tags: [], paths: ['/x'], host: 'homeserver', summary: null }));

describe('runBackup', () => {
  let tmp: string;
  let shares: string;
  let configDir: string;
  let db: DatabaseSync;
  let t: Date;
  let items: ItemStore;
  let areas: LegacyAreaStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let target: Target;
  let controller: AbortController;
  let calls: { repo: RepoAccess; request: BackupRequest }[];
  let backup: Mock<Backup>;
  let check: Mock<TargetService['check']>;
  let access: Mock<TargetService['access']>;
  let unlock: Mock<ResticClient['unlock']>;
  let usedBytes: Mock<ResticClient['usedBytes']>;
  let forget: Mock<ResticClient['forget']>;
  let prune: Mock<ResticClient['prune']>;
  let snapshots: Mock<ResticClient['snapshots']>;
  let stopController: AbortController;
  let runId: string;

  const now = (): Date => t;
  const advance = (ms: number): void => {
    t = new Date(t.getTime() + ms);
  };
  const steps = (id: string): RunStep[] => runs.get(id)!.steps;
  const codes = (id: string) => steps(id).map((s) => s.code);
  const runEvents = () => events.filter((e) => e.type === 'run');
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });
  const stateRows = (id: string): number =>
    (db.prepare('select count(*) as n from item_state where item_id = ?').get(id) as { n: number }).n;
  /** A backup stand-in that does `change` while it works, then ends well. */
  const changing = (change: () => void): Backup => async (repo, request) => {
    calls.push({ repo, request });
    change();
    return outcome();
  };

  /** A folder below `parent` (the shares by default), added as an item. */
  function folder(name: string, excluded: string[] = [], parent = shares): Item {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, excluded);
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access, check },
      restic: { backup, unlock, usedBytes, forget, prune, snapshots },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now,
      ...patch,
    };
  }

  function run(scope: RunScope = all, patch: Partial<RunnerDeps> = {}, trigger: RunTrigger = 'manual') {
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
    shares = path.join(tmp, 'shares');
    fs.mkdirSync(shares);
    configDir = path.join(tmp, 'config');
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    areas = new LegacyAreaStore(db);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
    // Cleaned up just now: no clean-up is due, unless a test says otherwise.
    targets.setLastPrunedAt(target.id, START);
    target = targets.get(target.id)!;
    areas.setTargets('folders', [target.id]);
    controller = new AbortController();
    stopController = new AbortController();
    calls = [];
    backup = vi.fn<Backup>(async (repo, request) => {
      calls.push({ repo, request });
      return outcome();
    });
    check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 }));
    access = vi.fn<TargetService['access']>((where) => repoOf(where));
    unlock = vi.fn<ResticClient['unlock']>(async () => {});
    usedBytes = vi.fn<ResticClient['usedBytes']>(async () => 5000);
    forget = vi.fn<ResticClient['forget']>(async () => ({ removed: 3, kept: 13 }));
    prune = vi.fn<ResticClient['prune']>(async () => ({ freedBytes: 3_200_000_000 }));
    // As many states as the app expects at that target: nothing is hidden, and a count changes nothing.
    snapshots = vi.fn<ResticClient['snapshots']>(async (repo) =>
      statesOf(targets.list().find((where) => where.location === repo.location)?.expectedStates ?? 0));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  describe('what it backs up', () => {
    it('backs up every enabled folder in the order they were added', async () => {
      const first = folder('Zeitschriften');
      const off = folder('Musik');
      const last = folder('Archiv');
      items.update(off.id, { enabled: false });
      expect(await run()).toBe('ok');
      expect(calls.map((c) => c.request.paths)).toEqual([[first.ref], [last.ref]]);
    });

    it('backs up the switched-on folders that tick the target in a scheduled run of that target', async () => {
      const first = folder('Dokumente');
      const off = folder('Musik');
      items.update(off.id, { enabled: false });
      items.addFolder(path.join(shares, 'Fremd'), [], []);
      fs.mkdirSync(path.join(shares, 'Fremd'));
      const last = folder('Archiv');
      runId = runs.add('schedule', { kind: 'target', targetId: target.id });
      expect(await runBackup(deps(), runId, { scope: { kind: 'target', targetId: target.id }, trigger: 'schedule' }, controller.signal, stopController.signal)).toBe('ok');
      expect(calls).toHaveLength(2);
      expect(calls.map((c) => c.request.paths)).toEqual([[first.ref], [last.ref]]);
      expect(runs.get(runId)).toMatchObject({ trigger: 'schedule', result: 'ok', itemCount: 2 });
    });

    it('backs up only the item of an item scope', async () => {
      folder('Dokumente');
      const fotos = folder('Fotos');
      expect(await run({ kind: 'item', itemId: fotos.id })).toBe('ok');
      expect(calls.map((c) => c.request.paths)).toEqual([[fotos.ref]]);
      expect(runs.get(runId)).toMatchObject({ itemCount: 1 });
    });

    it('records when the run began, apart from when it was queued', async () => {
      folder('Dokumente');
      folder('Fotos');
      runId = runs.add('manual', all);
      advance(90_000);
      let seen: unknown;
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request });
        seen = runs.get(runId);
        return outcome();
      });
      expect(await runBackup(deps(), runId, { scope: all, trigger: 'manual' }, controller.signal)).toBe('ok');
      expect(seen).toMatchObject({ queuedAt: START, startedAt: '2026-12-01T10:01:30.000Z', itemCount: 2, areas: ['folders'] });
      expect(runs.get(runId)).toMatchObject({ queuedAt: START, startedAt: '2026-12-01T10:01:30.000Z', result: 'ok' });
    });

    it('begins a run without entries too', async () => {
      expect(await run()).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ startedAt: START, itemCount: 0, areas: [], result: 'ok' });
    });

    it('a key added at the start of a run is the step emergency_key_added', async () => {
      folder('Dokumente');
      // Etappe 7, Design 3.4 Schritt 5: the check at the start laid the key a connect made; only that check says so.
      check.mockResolvedValueOnce({ reachable: true, freeBytes: 1000, totalBytes: 2000, keyAdded: true });
      expect(await run()).toBe('ok');
      const added = steps(runId).filter((step) => step.code === 'emergency_key_added');
      expect(added).toEqual([
        expect.objectContaining({ itemName: null, level: 'info', code: 'emergency_key_added', data: { targetName: 'Lokale Platte' } }),
      ]);
      // A run whose check added nothing has no such step.
      expect(await run()).toBe('ok');
      expect(codes(runId)).not.toContain('emergency_key_added');
    });

    it('a run that saved a pair records its target as reachable', async () => {
      const docs = folder('Dokumente');
      // Not reached twice before: a saved pair clears it, at the time of the pair, without space.
      targets.recordCheck(target.id, { kind: 'unreachable' }, '2026-12-01T08:00:00.000Z');
      targets.recordCheck(target.id, { kind: 'unreachable' }, '2026-12-01T09:00:00.000Z');
      const recordCheck = vi.spyOn(targets, 'recordCheck');
      advance(60_000);
      expect(await run()).toBe('ok');
      const saved = pairs.get(docs.id, target.id)!.lastSuccessAt!;
      expect(recordCheck).toHaveBeenCalledExactlyOnceWith(target.id, { kind: 'reachable', freeBytes: null, totalBytes: null }, saved);
      expect(targets.get(target.id)).toMatchObject({
        lastCheckAt: saved, reachProblem: null, unreachableChecks: 0, unreachableSince: null, freeBytes: null, checkedAt: null,
      });

      // A pair that failed records nothing.
      recordCheck.mockClear();
      backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, ''));
      expect(await run()).toBe('error');
      expect(pairs.get(docs.id, target.id)!.lastResult).toBe('error');
      expect(recordCheck).not.toHaveBeenCalled();

      // The store failing to note it costs the pair nothing.
      const lines: string[] = [];
      recordCheck.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      advance(60_000);
      expect(await run(all, { log: (line) => lines.push(line) })).toBe('ok');
      expect(pairs.get(docs.id, target.id)).toMatchObject({ lastResult: 'ok', lastSuccessAt: t.toISOString() });
      expect(lines).toContain('Die Erreichbarkeit von „Lokale Platte“ wurde nicht gespeichert: Error');
    });

    it('ends well with nothing in scope', async () => {
      const off = folder('Dokumente');
      items.update(off.id, { enabled: false });
      expect(await run({ kind: 'item', itemId: off.id })).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ result: 'ok', itemCount: 0, newBytes: 0, areas: [], steps: [] });
      expect(check).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(backup).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
      expect(events).toEqual([BEGIN_EVENT, ...END_EVENTS]);
    });
  });

  describe('what it hands to restic', () => {
    it('passes tags, host and excludes', async () => {
      const item = folder('Dokumente', ['Downloads', 'Fotos [alt]']);
      const docs = item.ref;
      await run();
      expect(calls[0]!.request).toEqual({ paths: [docs], host: 'homeserver',
        tags: ['kind-folder', `item-${item.id}`, 'name-dokumente'],
        excludes: [escapeExclude(path.join(docs, 'Downloads')), escapeExclude(path.join(docs, 'Fotos [alt]')), '.Recycle.Bin', '.Trash-*'] });
      expect(access).toHaveBeenCalledWith(target);
      expect(calls[0]!.repo).toEqual(repoOf(target));
      expect(backup.mock.calls[0]![3]).toBe(controller.signal);
    });

    it('leaves out a deeper folder, its parts joined the way of the platform (Etappe 16)', async () => {
      const item = folder('medien', ['Cache', 'Filme/Metadata', 'Musik/alt/[b]']);
      await run();
      expect(calls[0]!.request.excludes).toEqual([
        escapeExclude(path.join(item.ref, 'Cache')), escapeExclude(path.join(item.ref, 'Filme', 'Metadata')),
        escapeExclude(path.join(item.ref, 'Musik', 'alt', '[b]')), ...GENERAL_EXCLUDES,
      ]);
    });

    it('keeps the target out of its own backup', async () => {
      const docs = folder('Dokumente').ref;
      const inner = targets.add({ name: 'Innen', kind: 'local', location: path.join(docs, 'backup'), repoId: 'b'.repeat(64) });
      areas.setTargets('folders', [inner.id]);
      await run();
      expect(calls[0]!.request.excludes).toContain(escapeExclude(path.join(docs, 'backup')));
    });

    it('leaves out deselected subfolders, then the target and the data folder of the app, then the general ones', async () => {
      const item = folder('appdata', ['Plex [Cache]']);
      const inner = targets.add({ name: 'Innen', kind: 'local', location: path.join(item.ref, 'ziel'), repoId: 'b'.repeat(64) });
      areas.setTargets('folders', [inner.id]);
      const ownData = path.join(item.ref, 'unraid-backup');
      expect(await run(all, { configDir: ownData })).toBe('ok');
      expect(calls[0]!.request.excludes).toEqual([
        escapeExclude(path.join(item.ref, 'Plex [Cache]')), escapeExclude(inner.location), escapeExclude(ownData),
        ...GENERAL_EXCLUDES,
      ]);
    });

    it.each([
      ['homeserver', 'homeserver'],
      ['tower_2.lan', 'tower_2.lan'],
      ['Mein Server', 'Mein-Server'],
      ['Server\u{1F600}', 'Server-'],
      ['', 'unraid'],
      ['-x', 'unraid'],
    ])('gives restic the server name %j as host %j', async (serverName, host) => {
      folder('Dokumente');
      expect(await run(all, { serverName })).toBe('ok');
      expect(calls[0]!.request.host).toBe(host);
    });

    it('gives restic the name of the states from statesHost as host, and hostName(serverName) without it', async () => {
      folder('Dokumente');
      const statesHost = vi.fn(() => 'alter-server');
      expect(await run(all, { serverName: 'homeserver', statesHost })).toBe('ok');
      expect(calls[0]!.request.host).toBe('alter-server');
      expect(statesHost).toHaveBeenCalled();
      expect(await run(all, { serverName: 'Mein Server' })).toBe('ok');
      expect(calls[1]!.request.host).toBe('Mein-Server');
    });

    it.each([
      ['Vertr\u00e4ge', 'name-vertr-ge'],
      ['Fotos 2024 (alt)', 'name-fotos-2024--alt-'],
      ['My-Docs_v2', 'name-my-docs-v2'],
    ])('tags the folder %j as %j', async (name, tag) => {
      folder(name);
      expect(await run()).toBe('ok');
      expect(calls[0]!.request.tags[2]).toBe(tag);
    });
  });

  describe('how an item ends', () => {
    it('records a finished item', async () => {
      const item = folder('Dokumente');
      backup.mockImplementationOnce(async () => {
        advance(3000);
        return outcome();
      });
      expect(await run()).toBe('ok');
      expect(legacyState(items, item.id)).toMatchObject({ lastResult: 'ok', lastSizeBytes: 4096, lastDurationSeconds: 3, lastSnapshotId: 'snap-1' });
      expect(legacyState(items, item.id).lastSuccessAt).toBe('2026-12-01T10:00:03.000Z');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'states_removed']);
      expect(steps(runId)).toMatchObject([
        { itemName: 'Dokumente', level: 'info', code: 'backup_started', data: {}, detail: null },
        { itemName: 'Dokumente', level: 'info', code: 'backup_done', data: { newBytes: 1024, files: 12, durationSeconds: 3 }, detail: null },
        { itemName: 'Dokumente', level: 'info', code: 'states_removed', data: { count: 3 }, detail: null },
      ]);
      expect(runs.get(runId)).toMatchObject({ result: 'ok', newBytes: 1024, itemCount: 1, areas: ['folders'] });
    });

    it('goes on after one item fails', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, 'letzte zeilen'));
      expect(await run()).toBe('error');
      expect(legacyState(items, a.id).lastResult).toBe('error');
      expect(legacyState(items, b.id).lastResult).toBe('ok');
      expect(steps(runId).find((s) => s.code === 'backup_failed')).toMatchObject({ level: 'error', data: { reason: 'other' }, detail: 'letzte zeilen' });
    });

    it.each(['wrong_password', 'repo_missing', 'locked', 'not_installed', 'killed', 'target_full'] as const)('names the reason %s', async (kind) => {
      folder('Dokumente');
      backup.mockRejectedValueOnce(new ResticError('backup', kind, 1, 'zeilen'));
      expect(await run()).toBe('error');
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: 'Dokumente', level: 'error', code: 'backup_failed', data: { reason: kind, targetName: 'Lokale Platte' }, detail: 'zeilen',
      });
    });

    it('describes any other error by its name and message, cut short, and goes on', async () => {
      folder('Dokumente');
      const b = folder('Fotos');
      backup.mockRejectedValueOnce(new TypeError('x'.repeat(3000)));
      expect(await run()).toBe('error');
      const failed = steps(runId).find((s) => s.code === 'backup_failed')!;
      expect(failed).toMatchObject({ itemName: 'Dokumente', level: 'error', data: { reason: 'other' } });
      expect(failed.detail).toBe(`TypeError: ${'x'.repeat(3000)}`.slice(0, 2000));
      expect(failed.detail).toHaveLength(2000);
      expect(legacyState(items, b.id).lastResult).toBe('ok');
    });

    it('keeps the last success of an item that fails', async () => {
      const item = folder('Dokumente');
      const before = {
        lastSuccessAt: '2026-11-30T10:00:00.000Z', lastDurationSeconds: 7, lastSizeBytes: 99, lastResult: 'ok' as const,
        lastSnapshotId: 'alt', lastWarning: null, holdBytes: null,
      };
      legacySetState(items, item.id, before);
      backup.mockRejectedValueOnce(new ResticError('backup', 'locked', 11, ''));
      expect(await run()).toBe('error');
      expect(legacyState(items, item.id)).toEqual({ ...before, lastResult: 'error' });
    });

    it('goes on after a folder vanished', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      fs.rmSync(a.ref, { recursive: true });
      expect(await run()).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code, s.level])).toEqual([
        ['Dokumente', 'backup_started', 'info'], ['Dokumente', 'source_missing', 'error'],
        ['Fotos', 'backup_started', 'info'], ['Fotos', 'backup_done', 'info'], ['Fotos', 'states_removed', 'info'],
      ]);
      expect(legacyState(items, a.id).lastResult).toBe('error');
      expect(calls.map((c) => c.request.paths)).toEqual([[b.ref]]);
    });

    it('looks for each folder right before its backup', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      backup.mockImplementationOnce(async () => {
        fs.rmSync(b.ref, { recursive: true });
        return outcome();
      });
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'backup_started', 'source_missing', 'states_removed']);
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(legacyState(items, b.id).lastResult).toBe('error');
    });

    it('counts a file in place of the folder as missing', async () => {
      const item = folder('Dokumente');
      fs.rmSync(item.ref, { recursive: true });
      fs.writeFileSync(item.ref, 'kein Ordner');
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'source_missing']);
      expect(backup).not.toHaveBeenCalled();
    });

    it.runIf(process.platform !== 'win32')('refuses a folder that became a symbolic link', async () => {
      const item = folder('Dokumente');
      const real = path.join(shares, 'Echt');
      fs.mkdirSync(real);
      fs.rmSync(item.ref, { recursive: true });
      fs.symlinkSync(real, item.ref);
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'source_not_allowed']);
      expect(legacyState(items, item.id).lastResult).toBe('error');
      expect(backup).not.toHaveBeenCalled();
    });

    it('looks at the folder itself, not at where a link leads', async () => {
      // A junction on Windows (no admin rights needed), a symbolic link elsewhere.
      const item = folder('Dokumente');
      const real = path.join(shares, 'Echt');
      fs.mkdirSync(real);
      fs.rmSync(item.ref, { recursive: true });
      fs.symlinkSync(real, item.ref, 'junction');
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'source_not_allowed']);
      expect(backup).not.toHaveBeenCalled();
    });

    it('refuses a stored folder whose parent became a link, and still backs up an ordinary one', async () => {
      const item = folder(path.join('Ebene', 'Dokumente'));
      const free = folder('Fotos');
      // The same name below, but reached through a link now: inside the shares, or outside them.
      for (const elsewhere of [path.join(shares, 'Anders'), path.join(tmp, 'aussen')]) {
        fs.mkdirSync(path.join(elsewhere, 'Dokumente'), { recursive: true });
        fs.rmSync(path.join(shares, 'Ebene'), { recursive: true });
        fs.symlinkSync(elsewhere, path.join(shares, 'Ebene'), 'junction');
        calls = [];
        expect(await run()).toBe('error');
        expect(codes(runId)).toEqual(['backup_started', 'source_not_allowed', 'backup_started', 'backup_done', 'states_removed']);
        expect(legacyState(items, item.id).lastResult).toBe('error');
        expect(calls.map((c) => c.request.paths)).toEqual([[free.ref]]);
      }
    });

    it('fails an item whose folder cannot be checked, and goes on', async () => {
      const item = folder('Dokumente');
      const free = folder('Fotos');
      const stat = fsp.stat.bind(fsp);
      vi.spyOn(fsp, 'stat').mockImplementation(((p: string, options?: unknown) =>
        p === item.ref
          ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, stat '${p}'`), { code: 'EACCES', syscall: 'stat' }))
          : stat(p, options as never)) as typeof fsp.stat);
      expect(await run()).toBe('error');
      expect(steps(runId)[1]).toMatchObject({ itemName: 'Dokumente', level: 'error', code: 'backup_failed', data: { reason: 'other' } });
      expect(calls.map((c) => c.request.paths)).toEqual([[free.ref]]);
    });

    it.each(['the folder itself', 'a folder above it'])('refuses a folder when %s carries the marker', async (where) => {
      const docs = path.join(shares, 'Dokumente');
      fs.mkdirSync(docs);
      const item = where === 'the folder itself' ? items.addFolder(docs, []) : folder('Steuer', [], docs);
      writeSkipMarker(docs);
      const free = folder('Fotos');
      expect(await run()).toBe('error');
      expect(codes(runId).slice(0, 2)).toEqual(['backup_started', 'source_not_allowed']);
      expect(steps(runId)[1]).toMatchObject({ itemName: item.name, level: 'error' });
      expect(legacyState(items, item.id).lastResult).toBe('error');
      expect(backup).toHaveBeenCalledTimes(1);
      expect(calls[0]!.request.paths).toEqual([free.ref]);
    });

    it.each(['is a target', 'lies in a target', 'lies in the data folder of the app'])(
      'refuses a folder that %s',
      async (where) => {
        const place = path.join(shares, 'Sicherung');
        const item = folder(where === 'is a target' ? 'Sicherung' : path.join('Sicherung', 'alt'));
        const patch: Partial<RunnerDeps> = {};
        if (where === 'lies in the data folder of the app') patch.configDir = place;
        else targets.add({ name: 'Zweites', kind: 'local', location: place, repoId: 'c'.repeat(64) });
        folder('Fotos');
        expect(await run(all, patch)).toBe('error');
        expect(codes(runId).slice(0, 2)).toEqual(['backup_started', 'source_not_allowed']);
        expect(legacyState(items, item.id).lastResult).toBe('error');
        expect(backup).toHaveBeenCalledTimes(1);
      },
    );

    it('refuses a folder outside the shares', async () => {
      const outside = path.join(tmp, 'anderswo');
      fs.mkdirSync(outside);
      const item = items.addFolder(outside, []);
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'source_not_allowed']);
      expect(legacyState(items, item.id).lastResult).toBe('error');
      expect(backup).not.toHaveBeenCalled();
    });

    it('ends as a warning when files could not be read', async () => {
      const item = folder('Dokumente');
      backup.mockResolvedValueOnce(outcome({ complete: false, unreadable: ['/x/a', '/x/b'] }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'file_unreadable', 'file_unreadable', 'backup_done']);
      expect(steps(runId).slice(1, 3)).toMatchObject([
        { itemName: 'Dokumente', level: 'warning', data: { path: '/x/a' }, detail: null },
        { itemName: 'Dokumente', level: 'warning', data: { path: '/x/b' }, detail: null },
      ]);
      expect(legacyState(items, item.id)).toEqual({
        lastResult: 'warning', lastSuccessAt: START, lastDurationSeconds: 3, lastSizeBytes: 4096, lastSnapshotId: 'snap-1',
        lastWarning: 'unreadable', holdBytes: null,
      });
      expect(runs.get(runId)).toMatchObject({ result: 'warning', newBytes: 1024 });
    });

    it('ends as a warning when restic names unreadable files although it calls the backup complete', async () => {
      const item = folder('Dokumente');
      backup.mockResolvedValueOnce(outcome({ unreadable: ['/x/a'] }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'file_unreadable', 'backup_done']);
      expect(legacyState(items, item.id).lastResult).toBe('warning');
    });

    it('ends as a warning when restic calls the backup incomplete without naming files', async () => {
      const item = folder('Dokumente');
      backup.mockResolvedValueOnce(outcome({ complete: false }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done']);
      expect(legacyState(items, item.id).lastResult).toBe('warning');
    });

    it('names the first unreadable files and counts the rest', async () => {
      const item = folder('Dokumente');
      folder('Fotos');
      const unreadable = Array.from({ length: 300 }, (_, i) => `/x/datei-${i}`);
      backup.mockResolvedValueOnce(outcome({ complete: false, unreadable }));
      expect(await run()).toBe('warning');
      const first = steps(runId).filter((s) => s.itemName === 'Dokumente');
      expect(first.map((s) => s.code)).toEqual(['backup_started', ...Array(20).fill('file_unreadable'), 'more_unreadable', 'backup_done']);
      expect(first.find((s) => s.code === 'more_unreadable')!).toMatchObject({ level: 'warning', data: { count: 280 } });
      expect(first.find((s) => s.code === 'more_unreadable')!.data).toEqual({ count: 280, targetName: 'Lokale Platte' });
      expect(first.filter((s) => s.code === 'file_unreadable').map((s) => s.data.path)).toEqual(unreadable.slice(0, 20));
      expect(legacyState(items, item.id).lastResult).toBe('warning');
      expect(codes(runId).slice(-3)).toEqual(['backup_started', 'backup_done', 'states_removed']);
    });

    it('names every unreadable file up to the limit without counting', async () => {
      expect(MAX_UNREADABLE_STEPS_PER_ITEM).toBe(20);
      folder('Dokumente');
      const unreadable = Array.from({ length: 20 }, (_, i) => `/x/datei-${i}`);
      backup.mockResolvedValueOnce(outcome({ complete: false, unreadable }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', ...Array(20).fill('file_unreadable'), 'backup_done']);
    });
  });

  describe('the target', () => {
    it('reports a missing target choice', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      areas.setTargets('folders', []);
      expect(await run()).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code, s.level])).toEqual([
        ['Dokumente', 'no_target', 'error'], ['Fotos', 'no_target', 'error'],
      ]);
      // Without a target there is no pair to write to.
      expect(pairs.ofItem(a.id)).toEqual([]);
      expect(pairs.ofItem(b.id)).toEqual([]);
      expect(check).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
      expect(backup).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
      // The run counts pairs: none.
      expect(runs.get(runId)).toMatchObject({ result: 'error', itemCount: 0, newBytes: 0, areas: ['folders'] });
    });

    it('treats a target that is no longer stored as a missing choice', async () => {
      folder('Dokumente');
      areas.setTargets('folders', ['weg']);
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['no_target']);
      expect(check).not.toHaveBeenCalled();
      expect(backup).not.toHaveBeenCalled();
    });

    it('never writes to a target that is not the expected one', async () => {
      const item = folder('Dokumente');
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['target_unreachable']); expect(backup).not.toHaveBeenCalled(); expect(unlock).not.toHaveBeenCalled();
      expect(check).toHaveBeenCalledWith(target.id, controller.signal, { limit: 'runCheck' });
      expect(steps(runId)[0]).toMatchObject({ itemName: 'Dokumente', level: 'error' });
      expect(legacyState(items, item.id).lastResult).toBe('error');
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('counts a check that fails as not reachable', async () => {
      folder('Dokumente');
      folder('Fotos');
      check.mockRejectedValue(new Error('kaputt'));
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['target_unreachable', 'target_unreachable']);
      expect(backup).not.toHaveBeenCalled();
      expect(unlock).not.toHaveBeenCalled();
    });

    it('removes a stale lock once per run and survives a failing unlock', async () => {
      folder('Dokumente');
      folder('Fotos');
      expect(await run()).toBe('ok');
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(unlock).toHaveBeenCalledWith(repoOf(target), { all: false, signal: expect.any(AbortSignal) });
      expect(unlock.mock.invocationCallOrder[0]!).toBeLessThan(backup.mock.invocationCallOrder[0]!);
      unlock.mockRejectedValueOnce(new ResticError('unlock', 'other', 1, ''));
      expect(await run()).toBe('ok');
      expect(unlock).toHaveBeenCalledTimes(2);
      expect(backup).toHaveBeenCalledTimes(4);
      // Each unlock has a signal of its own, which aborts with the run's.
      const [first, second] = unlock.mock.calls.map(([, opts]) => opts!.signal!);
      expect(first).not.toBe(second);
      expect(second!.aborted).toBe(false);
      controller.abort();
      expect(second!.aborted).toBe(true);
      expect(limitStruck(second)).toBeNull();
    });

    it('stores what the target holds after the run', async () => {
      folder('Dokumente');
      expect(await run()).toBe('ok');
      expect(targets.get(target.id)!.usedBytes).toBe(5000);
      expect(usedBytes).toHaveBeenCalledWith(repoOf(target), expect.any(AbortSignal));
      expect(usedBytes.mock.invocationCallOrder[0]!).toBeGreaterThan(backup.mock.invocationCallOrder[0]!);
      const signal = usedBytes.mock.calls[0]![1]!;
      expect(signal.aborted).toBe(false);
      controller.abort(ABORT_BY_STOP);
      expect(signal.reason).toBe(ABORT_BY_STOP);
    });

    it('keeps the old size when it cannot be read', async () => {
      folder('Dokumente');
      targets.setUsedBytes(target.id, 777);
      usedBytes.mockRejectedValueOnce(new ResticError('stats', 'locked', 11, ''));
      expect(await run()).toBe('ok');
      expect(targets.get(target.id)!.usedBytes).toBe(777);
    });
  });

  describe('a cancel', () => {
    it('stops at a cancel and leaves the rest', async () => {
      const first = folder('Dokumente');
      const second = folder('Fotos');
      folder('Musik');
      backup.mockImplementationOnce(async () => {
        controller.abort();
        throw cancelledError();
      });
      expect(await run()).toBe('cancelled'); expect(backup).toHaveBeenCalledTimes(1); expect(codes(runId).at(-1)).toBe('cancelled');
      expect(steps(runId)).toMatchObject([
        { itemName: 'Dokumente', code: 'backup_started' },
        { itemName: 'Dokumente', code: 'cancelled', level: 'warning' },
      ]);
      expect(legacyState(items, first.id).lastResult).toBeNull();
      expect(legacyState(items, second.id).lastResult).toBeNull();
      expect(runs.get(runId)).toMatchObject({ result: 'cancelled', itemCount: 3, newBytes: 0 });
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('treats a cancel this run did not ask for as a failure, and goes on', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      backup.mockRejectedValueOnce(new ResticError('backup', 'cancelled', null, 'von au\u00dfen beendet'));
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'backup_failed', 'backup_started', 'backup_done', 'states_removed']);
      expect(steps(runId)[1]).toMatchObject({
        itemName: 'Dokumente', level: 'error', data: { reason: 'other' }, detail: 'von au\u00dfen beendet',
      });
      expect(legacyState(items, a.id).lastResult).toBe('error');
      expect(legacyState(items, b.id).lastResult).toBe('ok');
      expect(usedBytes).toHaveBeenCalledTimes(1);
    });

    it('keeps an item that finished although the cancel came, and stops before the next', async () => {
      const first = folder('Dokumente');
      folder('Fotos');
      folder('Musik');
      backup.mockImplementationOnce(async () => {
        controller.abort();
        return outcome();
      });
      expect(await run()).toBe('cancelled'); expect(backup).toHaveBeenCalledTimes(1);
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'cancelled']); expect(legacyState(items, first.id).lastResult).toBe('ok');
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning' });
      expect(runs.get(runId)).toMatchObject({ result: 'cancelled', newBytes: 1024 });
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('stops before the first item when the cancel came during the check', async () => {
      folder('Dokumente');
      check.mockImplementationOnce(async () => {
        controller.abort();
        return { reachable: true, freeBytes: null, totalBytes: null };
      });
      expect(await run()).toBe('cancelled');
      expect(codes(runId)).toEqual(['cancelled']);
      expect(backup).not.toHaveBeenCalled();
    });

    it('ends cancelled even after an item failed', async () => {
      folder('Dokumente');
      folder('Fotos');
      backup
        .mockRejectedValueOnce(new ResticError('backup', 'other', 1, ''))
        .mockImplementationOnce(async () => {
          controller.abort();
          throw cancelledError();
        });
      expect(await run()).toBe('cancelled');
    });
  });

  describe('a stop of the app', () => {
    it('ends as interrupted, not cancelled, and leaves the entries as they were', async () => {
      const first = folder('Dokumente');
      const second = folder('Fotos');
      backup.mockImplementationOnce(async () => {
        controller.abort(ABORT_BY_STOP);
        throw cancelledError();
      });
      expect(await run()).toBe('interrupted');
      expect(steps(runId)).toMatchObject([
        { itemName: 'Dokumente', code: 'backup_started' },
        { itemName: 'Dokumente', code: 'interrupted', level: 'warning' },
      ]);
      expect(legacyState(items, first.id).lastResult).toBeNull();
      expect(legacyState(items, second.id).lastResult).toBeNull();
      expect(runs.get(runId)).toMatchObject({ result: 'interrupted', itemCount: 2, newBytes: 0 });
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('keeps an item that finished although the stop came, and stops before the next', async () => {
      const first = folder('Dokumente');
      folder('Fotos');
      backup.mockImplementationOnce(async () => {
        controller.abort(ABORT_BY_STOP);
        return outcome();
      });
      expect(await run()).toBe('interrupted');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'interrupted']);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning' });
      expect(legacyState(items, first.id).lastResult).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ result: 'interrupted', newBytes: 1024 });
    });

    it('is a cancel when the stop comes after the button was pressed', async () => {
      folder('Dokumente');
      backup.mockImplementationOnce(async () => {
        controller.abort();
        controller.abort(ABORT_BY_STOP);
        throw cancelledError();
      });
      expect(await run()).toBe('cancelled');
      expect(codes(runId)).toEqual(['backup_started', 'cancelled']);
    });
  });

  describe('its end', () => {
    it('tells that it ended once its result is stored, before it announces the end', async () => {
      folder('Dokumente');
      const seen: [string, string | null, number][] = [];
      const ended = (id: string): void => {
        seen.push([id, runs.get(id)!.result, events.length]);
      };
      await run(all, { ended });
      expect(seen).toEqual([[runId, 'ok', events.length - END_EVENTS.length]]);
    });

    it('tells that it ended also when the result cannot be stored', async () => {
      folder('Dokumente');
      class Broken extends RunStore {
        override finish(): void {
          throw new Error('Datenbank weg');
        }
      }
      const ended = vi.fn<(id: string) => void>();
      await run(all, { runs: new Broken(db, now), ended, log: () => undefined });
      expect(ended).toHaveBeenCalledExactlyOnceWith(runId);
    });
  });

  describe('the result', () => {
    it('adds up what the stored items brought, and an error outweighs a warning', async () => {
      folder('Dokumente');
      folder('Fotos');
      folder('Musik');
      backup
        .mockResolvedValueOnce(outcome({ newBytes: 100 }))
        .mockRejectedValueOnce(new ResticError('backup', 'other', 1, ''))
        .mockResolvedValueOnce(outcome({ newBytes: 23, complete: false, unreadable: ['/x'] }));
      expect(await run()).toBe('error');
      expect(runs.get(runId)).toMatchObject({ result: 'error', newBytes: 123, itemCount: 3, areas: ['folders'] });
    });

    it('gives an item whose state cannot be written backup_failed, and goes on', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      class Broken extends ItemStore {
        override setSourceState(id: string, patch: Partial<SourceState>): void {
          if (id === a.id) throw new Error('Datenbank voll');
          super.setSourceState(id, patch);
        }
      }
      const log = vi.fn<(line: string) => void>();
      expect(await run(all, { items: new Broken(db, now), log })).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code])).toEqual([
        ['Dokumente', 'backup_started'], ['Dokumente', 'backup_done'], ['Dokumente', 'backup_failed'],
        ['Fotos', 'backup_started'], ['Fotos', 'backup_done'], ['Fotos', 'states_removed'],
      ]);
      expect(steps(runId)[2]).toMatchObject({ level: 'error', data: { reason: 'other' }, detail: 'Error: Datenbank voll' });
      expect(legacyState(items, b.id).lastResult).toBe('ok');
      expect(calls).toHaveLength(2);
      expect(runs.get(runId)).toMatchObject({ result: 'error', finishedAt: START, itemCount: 2 });
      expect(log).not.toHaveBeenCalled();
    });

    it('gives an item whose step cannot be written backup_failed, and goes on', async () => {
      folder('Dokumente');
      const b = folder('Fotos');
      class Broken extends RunStore {
        override addStep(id: string, step: Omit<RunStep, 'at'>): boolean {
          if (step.code === 'backup_started' && step.itemName === 'Dokumente') throw new Error('Protokoll klemmt');
          return super.addStep(id, step);
        }
      }
      expect(await run(all, { runs: new Broken(db, now) })).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code])).toEqual([
        ['Dokumente', 'backup_failed'], ['Fotos', 'backup_started'], ['Fotos', 'backup_done'], ['Fotos', 'states_removed'],
      ]);
      expect(steps(runId)[0]).toMatchObject({ data: { reason: 'other' }, detail: 'Error: Protokoll klemmt' });
      expect(legacyState(items, b.id).lastResult).toBe('ok');
    });

    it('ends with one step when something outside the items fails', async () => {
      folder('Dokumente');
      // The holds of the folders are read once before the first backup, outside every pair.
      class Broken extends ItemStore {
        override sourceState(): SourceState {
          throw new Error('Bereich kaputt');
        }
      }
      const log = vi.fn<(line: string) => void>();
      expect(await run(all, { items: new Broken(db, now), log })).toBe('error');
      expect(steps(runId)).toEqual([
        { at: START, itemName: null, level: 'error', code: 'backup_failed', data: { reason: 'other' }, detail: 'Error: Bereich kaputt' },
      ]);
      expect(runs.get(runId)).toMatchObject({ result: 'error', finishedAt: START, itemCount: 1 });
      expect(events).toEqual([BEGIN_EVENT, ...END_EVENTS]);
      expect(backup).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });

    it('finishes the run when the folders cannot be read', async () => {
      const item = folder('Dokumente');
      db.prepare('update items set excluded = ? where id = ?').run('{kaputt', item.id);
      expect(await run()).toBe('error');
      expect(runs.get(runId)).toMatchObject({ result: 'error', itemCount: 0, areas: [] });
      expect(steps(runId)).toMatchObject([{ itemName: null, level: 'error', code: 'backup_failed', data: { reason: 'other' } }]);
      expect(steps(runId)[0]!.detail).toMatch(/^SyntaxError: /);
      expect(events).toEqual([BEGIN_EVENT, ...END_EVENTS]);
    });

    it('begins a run whose entries cannot be read, so it ends with a start', async () => {
      const item = folder('Dokumente');
      db.prepare('update items set excluded = ? where id = ?').run('{kaputt', item.id);
      runId = runs.add('manual', all);
      advance(30_000);
      expect(await runBackup(deps(), runId, { scope: all, trigger: 'manual' }, controller.signal)).toBe('error');
      expect(runs.get(runId)).toMatchObject({
        queuedAt: START, startedAt: '2026-12-01T10:00:30.000Z', result: 'error', itemCount: 0, areas: [],
      });
      expect(steps(runId)).toMatchObject([{ itemName: null, level: 'error', code: 'backup_failed', data: { reason: 'other' } }]);
      expect(steps(runId)[0]!.detail).toMatch(/^SyntaxError: /);
    });

    it('logs a failure that no step can record', async () => {
      folder('Dokumente');
      class Broken extends RunStore {
        override addStep(): boolean {
          throw new Error('Protokoll voll');
        }
      }
      const log = vi.fn<(line: string) => void>();
      expect(await run(all, { runs: new Broken(db, now), log })).toBe('error');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toContain('Protokoll voll');
      expect(runs.get(runId)).toMatchObject({ result: 'error', steps: [] });
      expect(events.slice(-4)).toEqual(END_EVENTS);
    });

    it('resolves even when the run cannot be recorded', async () => {
      folder('Dokumente');
      class Broken extends RunStore {
        override finish(): void {
          throw new Error('Datenbank weg');
        }
      }
      const log = vi.fn<(line: string) => void>();
      expect(await run(all, { runs: new Broken(db, now), log })).toBe('ok');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toContain('Datenbank weg');
      expect(log.mock.calls[0]![0]).toContain(runId);
      expect(events.slice(-4)).toEqual(END_EVENTS);
    });

    it('resolves even when the log fails too', async () => {
      folder('Dokumente');
      class Broken extends RunStore {
        override finish(): void {
          throw new Error('Datenbank weg');
        }
      }
      const log = (): void => {
        throw new Error('Log weg');
      };
      expect(await run(all, { runs: new Broken(db, now), log })).toBe('ok');
      expect(events.slice(-4)).toEqual(END_EVENTS);
    });
  });

  describe('changes while it runs', () => {
    it('passes over an item removed while an earlier one is backed up, and backs up the ones after it', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      const c = folder('Musik');
      backup.mockImplementationOnce(changing(() => items.remove(b.id)));
      expect(await run()).toBe('ok');
      expect(calls.map((x) => x.request.paths)).toEqual([[a.ref], [c.ref]]);
      expect(steps(runId).map((s) => s.itemName)).toEqual(['Dokumente', 'Dokumente', 'Musik', 'Musik', 'Dokumente', 'Musik']);
      expect(legacyState(items, c.id).lastResult).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ result: 'ok', itemCount: 3 });
    });

    it('records the backup of an item removed during it, but writes no state for it', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      const log = vi.fn<(line: string) => void>();
      backup.mockImplementationOnce(changing(() => items.remove(a.id)));
      expect(await run(all, { log })).toBe('ok');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'backup_started', 'backup_done', 'states_removed']);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: 'Fotos' });
      expect(stateRows(a.id)).toBe(0);
      expect(legacyState(items, b.id).lastResult).toBe('ok');
      expect(log).not.toHaveBeenCalled();
    });

    it('records the failure of an item removed during it, but writes no state for it', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      backup.mockImplementationOnce(async () => {
        items.remove(a.id);
        throw new ResticError('backup', 'locked', 11, 'gesperrt');
      });
      expect(await run()).toBe('error');
      expect(codes(runId)).toEqual(['backup_started', 'backup_failed', 'backup_started', 'backup_done', 'states_removed']);
      expect(steps(runId)[1]).toMatchObject({ data: { reason: 'locked' }, detail: 'gesperrt' });
      expect(stateRows(a.id)).toBe(0);
      expect(legacyState(items, b.id).lastResult).toBe('ok');
    });

    it('passes over an item switched off while an earlier one is backed up', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      const c = folder('Musik');
      backup.mockImplementationOnce(changing(() => items.update(b.id, { enabled: false })));
      expect(await run()).toBe('ok');
      expect(calls.map((x) => x.request.paths)).toEqual([[a.ref], [c.ref]]);
      expect(steps(runId).map((s) => s.itemName)).not.toContain('Fotos');
      expect(legacyState(items, b.id).lastResult).toBeNull();
    });

    it('backs up a folder with the subfolders chosen when its turn comes', async () => {
      folder('Dokumente');
      const b = folder('Fotos');
      backup.mockImplementationOnce(changing(() => items.update(b.id, { excluded: ['Neu'] })));
      expect(await run()).toBe('ok');
      expect(calls[1]!.request.excludes).toEqual([escapeExclude(path.join(b.ref, 'Neu')), ...GENERAL_EXCLUDES]);
    });
  });

  describe('what it announces', () => {
    it('announces progress and the end', async () => {
      folder('Dokumente');
      folder('Fotos');
      await run();
      expect(events.filter((e) => e.type === 'run').at(0)).toMatchObject({ run: { itemName: 'Dokumente', itemIndex: 1, itemCount: 2 } });
      expect(events.filter((e) => e.type === 'run').at(-1)).toEqual({ type: 'run', run: null });
      expect(events.filter((e) => e.type === 'changed').map((e) => e.what)).toEqual(['runs', 'overview', 'runs', 'targets']);
    });

    it('announces that it began, each item, then the end, then what changed', async () => {
      folder('Dokumente');
      folder('Fotos');
      await run();
      expect(events).toEqual([
        BEGIN_EVENT,
        // Etappe 11 (T7.5): with the target's id and the entry's kind.
        { type: 'run', run: { id: runId, itemName: 'Dokumente', itemIndex: 1, itemCount: 2, percent: null, waiting: 0, targetName: 'Lokale Platte', targetId: target.id, area: 'folders' } },
        { type: 'run', run: { id: runId, itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0, targetName: 'Lokale Platte', targetId: target.id, area: 'folders' } },
        ...END_EVENTS,
      ]);
      expect(hub.current()).toBeNull();
    });

    it('announces progress at most once a second', async () => {
      folder('Dokumente');
      folder('Fotos');
      backup.mockImplementationOnce(async (_repo, _request, onProgress) => {
        for (const [ms, percent] of [[400, 0.1], [600, 0.2], [500, 0.3], [600, null]] as const) {
          advance(ms);
          onProgress!({ percent, filesDone: 1, bytesDone: 1, totalBytes: 1 });
        }
        advance(100);
        return outcome();
      });
      expect(await run()).toBe('ok');
      expect(runEvents().map((e) => (e.run === null ? null : [e.run.itemName, e.run.percent]))).toEqual([
        ['Dokumente', null], ['Dokumente', 0.2], ['Dokumente', null], ['Fotos', null], null,
      ]);
    });

    it('tells how many runs wait', async () => {
      folder('Dokumente');
      await run(all, { waiting: () => 2 });
      expect(runEvents()[0]).toMatchObject({ run: { waiting: 2 } });
    });

    it('carries on when a listener throws', async () => {
      const item = folder('Dokumente');
      const late: ServerEvent[] = [];
      hub.on(() => {
        throw new Error('kaputt');
      });
      hub.on((e) => late.push(e));
      backup.mockImplementationOnce(async (_repo, _request, onProgress) => {
        advance(2000);
        onProgress!({ percent: 0.5, filesDone: 1, bytesDone: 1, totalBytes: 1 });
        return outcome();
      });
      expect(await run()).toBe('ok');
      expect(late).toEqual(events);
      expect(late).toHaveLength(7);
      expect(legacyState(items, item.id).lastResult).toBe('ok');
    });
  });

  describe('the old states', () => {
    const tagsOf = (item: Item) => ['kind-folder', `item-${item.id}`];
    const forgottenTags = () => forget.mock.calls.map(([, request]) => request.tags);
    /** An entry backed up before, with the hold and the warning given. */
    const before = (item: Item, lastSizeBytes: number | null, hold: number | null = null): void => {
      legacySetState(items, item.id, {
        lastResult: hold === null ? 'ok' : 'warning', lastSuccessAt: START, lastSizeBytes,
        holdBytes: hold, lastWarning: hold === null ? null : 'shrunk',
      });
    };

    it('removes old states of each entry whose backup went well, after all backups', async () => {
      const a = folder('Dokumente'); const b = folder('Fotos'); const keep = { daily: 3, weekly: 0, monthly: 1 };
      targets.setRetention(target.id, keep);
      expect(await run()).toBe('ok');
      expect(forget.mock.calls.map(([, request]) => request)).toEqual([{ tags: tagsOf(a), keep }, { tags: tagsOf(b), keep }]);
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'backup_started', 'backup_done', 'states_removed', 'states_removed']);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: 'Fotos', level: 'info', data: { count: 3 } });
    });

    it('removes them at the target of the run, with its signal, after the last backup and before the target is measured', async () => {
      const a = folder('Dokumente');
      folder('Fotos');
      expect(await run()).toBe('ok');
      expect(forget).toHaveBeenCalledTimes(2);
      expect(forget.mock.calls[0]).toEqual([repoOf(target), { tags: tagsOf(a), keep: { daily: 7, weekly: 4, monthly: 12 } }, expect.any(AbortSignal)]);
      expect(forget.mock.invocationCallOrder[0]!).toBeGreaterThan(backup.mock.invocationCallOrder[1]!);
      expect(forget.mock.invocationCallOrder[1]!).toBeLessThan(usedBytes.mock.invocationCallOrder[0]!);
      expect(steps(runId).at(-2)).toEqual({
        at: START, itemName: 'Dokumente', level: 'info', code: 'states_removed', data: { count: 3, targetName: 'Lokale Platte' }, detail: null,
      });
      // Each forget has a signal of its own, which aborts with the run's.
      const [first, second] = forget.mock.calls.map(([, , signal]) => signal!);
      expect(first).not.toBe(second);
      expect([first!.aborted, second!.aborted]).toEqual([false, false]);
      controller.abort();
      expect([first!.aborted, second!.aborted]).toEqual([true, true]);
    });

    it('takes the two tags from the stored id, never from the name', async () => {
      const a = folder('Fotos 2024 (alt)');
      expect(await run()).toBe('ok');
      expect(forgottenTags()).toEqual([['kind-folder', `item-${a.id}`]]);
    });

    it('keeps the old states of a folder that shrank to less than half', async () => {
      const a = folder('Dokumente'); legacySetState(items, a.id, { lastResult: 'ok', lastSuccessAt: START, lastSizeBytes: 100_000_000 });
      backup.mockResolvedValueOnce(outcome({ totalBytes: 49_999_999 }));
      expect(await run()).toBe('warning'); expect(forget).not.toHaveBeenCalled();
      expect(steps(runId).at(-1)).toMatchObject({ itemName: 'Dokumente', level: 'warning', code: 'retention_paused',
        data: { sizeBytes: 49_999_999, previousBytes: 100_000_000 } });
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'shrunk', lastSizeBytes: 49_999_999, holdBytes: 100_000_000 });
    });

    describe('a size measured with other subfolders (Beta, 20.12.2026)', () => {
      let settings: SettingsStore;
      const key = (item: Item): string => `size-outdated:${item.id}`;

      beforeEach(() => {
        settings = new SettingsStore(db);
      });

      it('a stored backup with the subfolders stored now clears the mark', async () => {
        const a = folder('medien', ['Alt']); before(a, 100_000_000);
        settings.set(key(a), '1');
        settings.set(`shrink-expected:${a.id}`, '1');
        backup.mockResolvedValueOnce(outcome({ totalBytes: 10_000_000 }));
        expect(await run(all, { shrinkExpected: settings })).toBe('ok');
        expect(items.sourceState(a.id).lastSizeBytes).toBe(10_000_000);
        expect(settings.get(key(a))).toBeNull();
      });

      it('the mark stays when the subfolders changed while the backup ran: its size is that of the old ones', async () => {
        const a = folder('medien', ['Alt']);
        settings.set(key(a), '1');
        backup.mockImplementationOnce(async () => {
          items.update(a.id, { excluded: ['Alt', 'Roh'] });
          return outcome({ totalBytes: 10_000_000 });
        });
        expect(await run(all, { shrinkExpected: settings })).toBe('ok');
        expect(items.sourceState(a.id).lastSizeBytes).toBe(10_000_000);
        expect(settings.get(key(a))).toBe('1');
      });

      it('a backup that fails clears nothing', async () => {
        const a = folder('medien');
        settings.set(key(a), '1');
        backup.mockRejectedValueOnce(new Error('kaputt'));
        await run(all, { shrinkExpected: settings });
        expect(settings.get(key(a))).toBe('1');
      });
    });

    describe('what is usual for an entry (Etappe 21)', () => {
      let settings: SettingsStore;
      const usualOf = (item: Item): { recent: unknown[]; odd: unknown } | null => {
        const row = db.prepare("select value from settings where key like 'usual:' || ? || ':%'").get(item.id) as { value: string } | undefined;
        return row === undefined ? null : JSON.parse(row.value) as { recent: unknown[]; odd: unknown };
      };
      const day = async (newBytes: number): Promise<void> => {
        backup.mockResolvedValueOnce(outcome({ newBytes, totalBytes: 10_000_000_000 }));
        expect(await run(all, { usual: settings, shrinkExpected: settings })).toBe('ok');
      };

      beforeEach(() => {
        settings = new SettingsStore(db);
      });

      it('leaves the first backup out, tells a jump, keeps the run ok, and goes with the entry', async () => {
        const a = folder('Fotos');
        await day(10_000_000_000);
        expect(usualOf(a)).toBeNull();
        for (let i = 0; i < 5; i += 1) await day(1_000_000);
        expect(usualOf(a)).toMatchObject({ odd: null });
        await day(9_000_000_000);
        expect(usualOf(a)).toMatchObject({ odd: { kind: 'grown', newBytes: 9_000_000_000, usualBytes: 1_000_000 } });
        items.remove(a.id);
        expect(usualOf(a)).toBeNull();
      });

      it('new data after choosing other subfolders is what the person asked for', async () => {
        const a = folder('Fotos');
        for (let i = 0; i < 6; i += 1) await day(1_000_000);
        settings.set(`size-outdated:${a.id}`, '1');
        await day(9_000_000_000);
        expect(usualOf(a)!.odd).toBeNull();
        expect(usualOf(a)!.recent).toHaveLength(6);
      });

      it('a store that cannot be written never fails the backup', async () => {
        const a = folder('Fotos');
        await day(1);
        const broken = { get: () => null, set: () => { throw new Error('voll'); } };
        backup.mockResolvedValueOnce(outcome({ newBytes: 1, totalBytes: 10_000_000_000 }));
        expect(await run(all, { usual: broken })).toBe('ok');
        expect(usualOf(a)).toBeNull();
      });
    });

    describe('a shrink the person expects (Etappe 16)', () => {
      let settings: SettingsStore;
      const key = (item: Item): string => `shrink-expected:${item.id}`;

      beforeEach(() => {
        settings = new SettingsStore(db);
      });

      it('sets no hold, stores the new size, removes old states and clears the mark', async () => {
        const a = folder('medien'); before(a, 100_000_000);
        settings.set(key(a), '1');
        backup.mockResolvedValueOnce(outcome({ totalBytes: 10_000_000 }));
        expect(await run(all, { shrinkExpected: settings })).toBe('ok');
        expect(codes(runId)).not.toContain('retention_paused');
        expect(forget).toHaveBeenCalledTimes(1);
        expect(items.sourceState(a.id)).toEqual({ lastSizeBytes: 10_000_000, holdBytes: null });
        expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'ok', lastWarning: null });
        expect(settings.get(key(a))).toBeNull();
        // The next shrink is guarded again.
        backup.mockResolvedValueOnce(outcome({ totalBytes: 1_000_000 }));
        expect(await run(all, { shrinkExpected: settings })).toBe('warning');
        expect(items.sourceState(a.id)).toEqual({ lastSizeBytes: 1_000_000, holdBytes: 10_000_000 });
      });

      it('changes nothing while a hold stands, and the mark stays', async () => {
        const a = folder('medien'); before(a, 40_000_000, 100_000_000);
        settings.set(key(a), '1');
        backup.mockResolvedValueOnce(outcome({ totalBytes: 10_000_000 }));
        expect(await run(all, { shrinkExpected: settings })).toBe('warning');
        expect(forget).not.toHaveBeenCalled();
        expect(items.sourceState(a.id)).toEqual({ lastSizeBytes: 10_000_000, holdBytes: 100_000_000 });
        expect(settings.get(key(a))).toBe('1');
      });

      it('holds as before without the mark, and the mark of another entry does not count', async () => {
        const a = folder('medien'); before(a, 100_000_000);
        const b = folder('appdata');
        settings.set(key(b), '1');
        backup.mockResolvedValueOnce(outcome({ totalBytes: 10_000_000 }));
        expect(await run(all, { shrinkExpected: settings })).toBe('warning');
        expect(steps(runId).find((s) => s.code === 'retention_paused')).toMatchObject({ itemName: 'medien' });
        expect(items.sourceState(a.id)).toEqual({ lastSizeBytes: 10_000_000, holdBytes: 100_000_000 });
        // b had no size before: nothing to compare with, and its mark is used up by its stored backup.
        expect(settings.get(key(b))).toBeNull();
      });
    });

    it('records a retention that fails as a warning and leaves the entry in order', async () => {
      const a = folder('Dokumente'); folder('Fotos');
      forget.mockRejectedValueOnce(new ResticError('forget', 'locked', 11, 'repository is already locked'));
      expect(await run()).toBe('warning'); expect(forget).toHaveBeenCalledTimes(1);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: 'retention_failed',
        data: { reason: 'locked' }, detail: 'repository is already locked' });
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'ok', lastWarning: null });
    });

    it('records any other error of the retention by its name and message, and still measures the target', async () => {
      const a = folder('Dokumente');
      forget.mockRejectedValueOnce(new TypeError('restic: forget needs exactly the tags'));
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toMatchObject({
        itemName: null, level: 'warning', code: 'retention_failed', data: { reason: 'other' },
        detail: 'TypeError: restic: forget needs exactly the tags',
      });
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(usedBytes).toHaveBeenCalledTimes(1);
    });

    it('treats a retention ended from outside as failed, not as cancelled', async () => {
      folder('Dokumente');
      forget.mockRejectedValueOnce(new ResticError('forget', 'cancelled', null, 'von außen beendet'));
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toMatchObject({ code: 'retention_failed', data: { reason: 'other' }, detail: 'von außen beendet' });
    });

    it.each([
      ['cancelled', undefined],
      ['interrupted', ABORT_BY_STOP],
    ] as const)('ends as %s when its own abort ends the retention, and stops removing', async (result, reason) => {
      const a = folder('Dokumente');
      folder('Fotos');
      forget.mockImplementationOnce(async () => {
        controller.abort(reason);
        throw new ResticError('forget', 'cancelled', null, '');
      });
      expect(await run()).toBe(result);
      expect(forget).toHaveBeenCalledTimes(1);
      expect(codes(runId).slice(-2)).toEqual(['backup_done', result]);
      // States may already be gone: no count is claimed.
      expect(steps(runId).at(-1)).toEqual({ at: START, itemName: 'Dokumente', level: 'warning', code: result, data: { targetName: 'Lokale Platte' }, detail: null });
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('stops removing when the run is cancelled between two entries', async () => {
      folder('Dokumente');
      folder('Fotos');
      forget.mockImplementationOnce(async () => {
        controller.abort();
        return { removed: 2, kept: 7 };
      });
      expect(await run()).toBe('cancelled');
      expect(forget).toHaveBeenCalledTimes(1);
      expect(codes(runId).slice(-2)).toEqual(['states_removed', 'cancelled']);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning' });
    });

    it('records no step when nothing was removed', async () => {
      folder('Dokumente');
      forget.mockResolvedValueOnce({ removed: 0, kept: 1 });
      expect(await run()).toBe('ok');
      expect(forget).toHaveBeenCalledTimes(1);
      expect(codes(runId)).toEqual(['backup_started', 'backup_done']);
    });

    it.each<[string, (a: Item) => void, 'some' | 'none']>([
      ['was incomplete', () => backup.mockResolvedValueOnce(outcome({ complete: false })), 'some'],
      ['had unreadable files', () => backup.mockResolvedValueOnce(outcome({ unreadable: ['/x/a'] })), 'some'],
      ['failed', () => backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, '')), 'some'],
      ['was refused', (a) => fs.rmSync(a.ref, { recursive: true }), 'some'],
      ['was cancelled', () => backup.mockImplementationOnce(async () => {
        controller.abort();
        throw cancelledError();
      }), 'none'],
      ['was interrupted by a stop', () => backup.mockImplementationOnce(async () => {
        controller.abort(ABORT_BY_STOP);
        throw cancelledError();
      }), 'none'],
      ['went well, but the run was cancelled during it', () => backup.mockImplementationOnce(async () => {
        controller.abort();
        return outcome();
      }), 'none'],
      ['went well, but the app stopped during it', () => backup.mockImplementationOnce(async () => {
        controller.abort(ABORT_BY_STOP);
        return outcome();
      }), 'none'],
      ['went well, but the entry was switched off meanwhile', (a) => backup.mockImplementationOnce(changing(() => items.update(a.id, { enabled: false }))), 'some'],
      ['went well, but the entry was removed meanwhile', (a) => backup.mockImplementationOnce(changing(() => items.remove(a.id))), 'some'],
      ['went well while its hold stays', (a) => {
        before(a, 40_000_000, 100_000_000);
        backup.mockResolvedValueOnce(outcome({ totalBytes: 40_000_000 }));
      }, 'some'],
      ['went well and ended its hold', (a) => {
        before(a, 40_000_000, 100_000_000);
        backup.mockResolvedValueOnce(outcome({ totalBytes: 60_000_000 }));
      }, 'some'],
    ])('removes nothing for an entry whose backup %s', async (_case, arrange, others) => {
      const first = folder('Archiv');
      const a = folder('Dokumente');
      // The entry before it goes well; only an abort keeps its old states too.
      backup.mockResolvedValueOnce(outcome());
      arrange(a);
      await run();
      expect(forgottenTags()).toEqual(others === 'some' ? [tagsOf(first)] : []);
    });

    it('ends a run that was cancelled during its last backup as cancelled, with nothing removed', async () => {
      const a = folder('Dokumente');
      backup.mockImplementationOnce(async () => {
        controller.abort();
        return outcome();
      });
      expect(await run()).toBe('cancelled');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'cancelled']);
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(forget).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('removes nothing when the target is not the expected one or not chosen', async () => {
      folder('Dokumente');
      check.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
      expect(await run()).toBe('error');
      areas.setTargets('folders', []);
      expect(await run()).toBe('error');
      expect(forget).not.toHaveBeenCalled();
    });

    it.each<[string, number | null, number]>([
      ['half the old size', 100_000_000, 50_000_000],
      ['a folder below the least size', 999_999, 1],
      ['a folder without an old size', null, 1],
      ['a folder of 900 KB that drops to 100 KB', 900_000, 100_000],
      ['a folder that was empty and stays empty', 0, 0],
    ])('does not hold back at %s', async (_case, previous, totalBytes) => {
      expect(SHRINK_GUARD_MIN_BYTES).toBe(1_000_000);
      const a = folder('Dokumente');
      before(a, previous);
      backup.mockResolvedValueOnce(outcome({ totalBytes }));
      expect(await run()).toBe('ok');
      expect(forget).toHaveBeenCalledTimes(1);
      expect(codes(runId)).not.toContain('retention_paused');
      expect(legacyState(items, a.id)).toMatchObject({ holdBytes: null, lastWarning: null, lastSizeBytes: totalBytes });
    });

    it('does not hold back a new entry whose first backup reads nothing', async () => {
      const a = folder('Dokumente');
      backup.mockResolvedValueOnce(outcome({ totalBytes: 0 }));
      expect(await run()).toBe('ok');
      expect(forget).toHaveBeenCalledTimes(1);
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'ok', holdBytes: null, lastWarning: null, lastSizeBytes: 0 });
    });

    it('holds a folder of 60 MB that reads nothing, and removes nothing for it in that run', async () => {
      const first = folder('Archiv');
      const a = folder('Dokumente');
      before(a, 60_000_000);
      backup.mockResolvedValueOnce(outcome());
      backup.mockResolvedValueOnce(outcome({ totalBytes: 0 }));
      expect(await run()).toBe('warning');
      expect(steps(runId).find((s) => s.code === 'retention_paused')).toMatchObject({
        itemName: 'Dokumente', level: 'warning', data: { sizeBytes: 0, previousBytes: 60_000_000 },
      });
      expect(forgottenTags()).toEqual([tagsOf(first)]);
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 60_000_000, lastSizeBytes: 0 });
    });

    it.each<[string, number, number]>([
      ['a folder of 5 MB that drops to 2 MB', 5_000_000, 2_000_000],
      ['a folder of 900 KB that drops to nothing', 900_000, 0],
    ])('holds back %s', async (_case, previous, totalBytes) => {
      const a = folder('Dokumente');
      before(a, previous);
      backup.mockResolvedValueOnce(outcome({ totalBytes }));
      expect(await run()).toBe('warning');
      expect(forget).not.toHaveBeenCalled();
      expect(steps(runId).at(-1)).toMatchObject({ code: 'retention_paused', data: { sizeBytes: totalBytes, previousBytes: previous } });
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'shrunk', holdBytes: previous, lastSizeBytes: totalBytes });
    });

    it('ends the hold of a small folder once it is half its held size again', async () => {
      const a = folder('Dokumente');
      before(a, 0, 300_000);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 200_000 }));
      expect(await run()).toBe('ok');
      expect(forget).not.toHaveBeenCalled();
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'ok', lastWarning: null, holdBytes: null, lastSizeBytes: 200_000 });
    });

    it('holds back at an incomplete backup that read less than half', async () => {
      const a = folder('Dokumente');
      before(a, 100_000_000);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 1, complete: false, unreadable: ['/x/a'] }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'file_unreadable', 'backup_done', 'retention_paused']);
      expect(steps(runId).at(-1)).toMatchObject({ level: 'warning', data: { sizeBytes: 1, previousBytes: 100_000_000 } });
      expect(forget).not.toHaveBeenCalled();
      // Shrunk and incomplete: confirming the size later must leave the entry incomplete.
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', holdBytes: 100_000_000, lastWarning: 'shrunk_unreadable', lastSizeBytes: 1 });
    });

    it('keeps the hold after a dying disk: an incomplete backup, then a clean one of the same size', async () => {
      const a = folder('Dokumente');
      before(a, 10_000_000_000);
      // Night 1: read errors, 4 GB of 10 GB read.
      backup.mockResolvedValueOnce(outcome({ totalBytes: 4_000_000_000, complete: false, unreadable: ['/x/a'] }));
      expect(await run()).toBe('warning');
      expect(legacyState(items, a.id)).toMatchObject({ holdBytes: 10_000_000_000, lastWarning: 'shrunk_unreadable', lastSizeBytes: 4_000_000_000 });
      // Night 2: the disk is gone, the backup is clean and reads the same 4 GB.
      backup.mockResolvedValueOnce(outcome({ totalBytes: 4_000_000_000 }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'retention_paused']);
      expect(legacyState(items, a.id)).toMatchObject({
        lastResult: 'warning', holdBytes: 10_000_000_000, lastWarning: 'shrunk', lastSizeBytes: 4_000_000_000,
      });
      expect(forget).not.toHaveBeenCalled();
    });

    it('holds the states until the folder is half its old size again', async () => {
      const a = folder('Dokumente');
      before(a, 30_000_000, 100_000_000);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 40_000_000 }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'retention_paused']);
      expect(steps(runId).at(-1)).toMatchObject({
        itemName: 'Dokumente', level: 'warning', data: { sizeBytes: 40_000_000, previousBytes: 100_000_000 },
      });
      expect(forget).not.toHaveBeenCalled();
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'shrunk', holdBytes: 100_000_000, lastSizeBytes: 40_000_000 });

      backup.mockResolvedValueOnce(outcome({ totalBytes: 50_000_000 }));
      expect(await run()).toBe('ok');
      expect(codes(runId)).toEqual(['backup_started', 'backup_done']);
      expect(forget).not.toHaveBeenCalled();
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'ok', lastWarning: null, holdBytes: null, lastSizeBytes: 50_000_000 });

      backup.mockResolvedValueOnce(outcome({ totalBytes: 50_000_000 }));
      expect(await run()).toBe('ok');
      expect(forgottenTags()).toEqual([tagsOf(a)]);
    });

    it('holds the states through a failed backup', async () => {
      const a = folder('Dokumente');
      before(a, 40_000_000, 100_000_000);
      backup.mockRejectedValueOnce(new ResticError('backup', 'locked', 11, ''));
      expect(await run()).toBe('error');
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'error', lastWarning: 'shrunk', holdBytes: 100_000_000 });
      fs.rmSync(a.ref, { recursive: true });
      expect(await run()).toBe('error');
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'error', lastWarning: 'shrunk', holdBytes: 100_000_000 });
      fs.mkdirSync(a.ref);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 40_000_000, complete: false, unreadable: ['/x/a'] }));
      expect(await run()).toBe('warning');
      expect(codes(runId)).toEqual(['backup_started', 'file_unreadable', 'backup_done', 'retention_paused']);
      expect(legacyState(items, a.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'shrunk_unreadable', holdBytes: 100_000_000 });
      expect(forget).not.toHaveBeenCalled();
    });

    it('sets a hold from the new size on once an old hold has ended', async () => {
      const a = folder('Dokumente');
      before(a, 40_000_000, 300_000_000);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 200_000_000 }));
      expect(await run()).toBe('ok');
      expect(legacyState(items, a.id)).toMatchObject({ holdBytes: null, lastSizeBytes: 200_000_000 });
      backup.mockResolvedValueOnce(outcome({ totalBytes: 99_999_999 }));
      expect(await run()).toBe('warning');
      expect(legacyState(items, a.id)).toMatchObject({ holdBytes: 200_000_000, lastWarning: 'shrunk' });
      expect(forget).not.toHaveBeenCalled();
    });

    it('goes on removing for the other entries while one is held', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      before(a, 100_000_000);
      backup.mockResolvedValueOnce(outcome({ totalBytes: 1 }));
      expect(await run()).toBe('warning');
      expect(forgottenTags()).toEqual([tagsOf(b)]);
    });

    it('uses the retention stored when the old states are removed', async () => {
      folder('Dokumente');
      backup.mockImplementationOnce(changing(() => targets.setRetention(target.id, { daily: 1, weekly: 0, monthly: 0 })));
      expect(await run()).toBe('ok');
      expect(forget.mock.calls[0]![1].keep).toEqual({ daily: 1, weekly: 0, monthly: 0 });
    });

    it('removes the old states at the target the run began with, also when the choice changes meanwhile', async () => {
      const a = folder('Dokumente');
      const other = targets.add({ name: 'Andere', kind: 'local', location: path.join(tmp, 'anders'), repoId: 'b'.repeat(64) });
      // The folder ticks the other target instead: this run still backs it up into the first, and thins it there.
      backup.mockImplementationOnce(changing(() => items.update(a.id, { targetIds: [other.id] })));
      expect(await run()).toBe('ok');
      expect(forget.mock.calls).toEqual([[repoOf(target), { tags: tagsOf(a), keep: { daily: 7, weekly: 4, monthly: 12 } }, expect.any(AbortSignal)]]);
      expect(access.mock.calls.map(([where]) => where.id)).toEqual(access.mock.calls.map(() => target.id));
    });

    it('removes every lock before the run while one of an interrupted run may be left', async () => {
      folder('Dokumente');
      const signal = expect.any(AbortSignal);
      await run(all, { removeAllLocks: () => true });
      expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: true, signal });
      await run(all, { removeAllLocks: () => false });
      expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: false, signal });
      await run();
      expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: false, signal });
      const broken = (): boolean => {
        throw new Error('Einstellungen weg');
      };
      expect(await run(all, { removeAllLocks: broken })).toBe('ok');
      expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: false, signal });
      expect(unlock).toHaveBeenCalledTimes(4);
    });
  });

  describe('the number of states at the target', () => {
    const expected = (): number | null => targets.get(target.id)!.expectedStates;

    it.each([[9, 9], [12, 12], [5, 9]])(
      'adds the stored backups, takes off the removed states, and a count of %j at the end makes it %j',
      async (count, after) => {
        folder('Dokumente');
        folder('Fotos');
        targets.setExpectedStates(target.id, 10);
        forget.mockResolvedValueOnce({ removed: 3, kept: 7 }).mockResolvedValueOnce({ removed: 0, kept: 7 });
        snapshots.mockResolvedValueOnce(statesOf(count));
        expect(await run()).toBe('ok');
        // 10 + 2 - 3 = 9 before the count; the count only raises it.
        expect(snapshots).toHaveBeenCalledExactlyOnceWith(repoOf(target), [], expect.any(AbortSignal));
        expect(snapshots.mock.invocationCallOrder[0]!).toBeGreaterThan(forget.mock.invocationCallOrder[1]!);
        expect(expected()).toBe(after);
        const signal = snapshots.mock.calls[0]![2]!;
        expect(signal.aborted).toBe(false);
        controller.abort();
        expect(signal.aborted).toBe(true);
      },
    );

    it('counts an incomplete backup that stored a state, and not a backup that failed', async () => {
      folder('Dokumente');
      folder('Fotos');
      targets.setExpectedStates(target.id, 10);
      backup.mockResolvedValueOnce(outcome({ complete: false, unreadable: ['/x/a'] }));
      backup.mockRejectedValueOnce(new ResticError('backup', 'other', 1, ''));
      snapshots.mockResolvedValueOnce(statesOf(0));
      expect(await run()).toBe('error');
      expect(forget).not.toHaveBeenCalled();
      expect(expected()).toBe(11);
    });

    it('takes the first count as the number while none is known', async () => {
      folder('Dokumente');
      snapshots.mockResolvedValueOnce(statesOf(4));
      expect(await run()).toBe('ok');
      expect(expected()).toBe(4);
    });

    it('leaves the number as it is when the count at the end fails', async () => {
      folder('Dokumente');
      targets.setExpectedStates(target.id, 10);
      snapshots.mockRejectedValueOnce(new ResticError('snapshots', 'locked', 11, 'repository is already locked'));
      expect(await run()).toBe('ok');
      // 10 + 1 - 3.
      expect(expected()).toBe(8);
    });

    it('keeps what a cancelled run stored, and counts nothing after the cancel', async () => {
      folder('Dokumente');
      folder('Fotos');
      targets.setExpectedStates(target.id, 10);
      backup.mockImplementationOnce(async () => {
        controller.abort();
        return outcome();
      });
      expect(await run()).toBe('cancelled');
      expect(snapshots).not.toHaveBeenCalled();
      expect(expected()).toBe(11);
    });

    it('takes nothing off for a removal cut off by the run\'s own abort: it may or may not have removed states', async () => {
      folder('Dokumente');
      targets.setExpectedStates(target.id, 10);
      forget.mockImplementationOnce(async () => {
        controller.abort();
        throw new ResticError('forget', 'cancelled', null, '');
      });
      expect(await run()).toBe('cancelled');
      // Too high rather than too low: a later clean-up waits for the owner rather than run on a part of the target.
      expect(expected()).toBe(11);
    });
  });

  describe('the clean-up', () => {
    const PRUNE_CODES = ['pruned', 'prune_failed', 'prune_unreachable', 'prune_states_missing'];
    /** Never cleaned up: the clean-up is due. */
    const due = (where: Target = target): void => {
      db.prepare('update targets set last_pruned_at = null where id = ?').run(where.id);
    };
    const health = { reachable: true, freeBytes: 1000, totalBytes: 2000 };
    /** A promise held until `release`. */
    function held<T>() {
      let release!: (value: T) => void;
      const promise = new Promise<T>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }
    /** A prune that ends only on its signal, with `cancelled`, as restic does; never on its own. */
    const untilAborted: ResticClient['prune'] = (_repo, _opts, signal) =>
      new Promise((_resolve, reject) => {
        const cancelled = () => reject(new ResticError('prune', 'cancelled', null, ''));
        if (signal?.aborted) cancelled();
        else signal?.addEventListener('abort', cancelled, { once: true });
      });
    const pruneSignal = (): AbortSignal => prune.mock.calls[0]![2]!;

    beforeEach(() => {
      due();
    });

    it('cleans up the target after the old states are removed, when the last clean-up is a week ago', async () => {
      folder('Dokumente');
      expect(await run()).toBe('ok');
      expect(codes(runId).slice(-2)).toEqual(['states_removed', 'pruned']);
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'info',
        data: { freedBytes: 3_200_000_000, targetName: 'Lokale Platte', durationSeconds: expect.any(Number) } });
      expect(prune).toHaveBeenCalledWith(repoOf(target), { maxRepackMiB: expect.any(Number), maxUnusedPercent: 5 }, expect.any(AbortSignal));
      expect(targets.get(target.id)!.lastPrunedAt).not.toBeNull();
      expect(await run()).toBe('ok'); expect(prune).toHaveBeenCalledTimes(1);   // eine Woche ist noch nicht um
    });

    it('closes the gate of the target for readers while it cleans up, and opens it again also after a failure', async () => {
      folder('Dokumente');
      const gate = new ReadGate({ drainMs: 10, waitMs: 10, abortWaitMs: 10, readsPerTarget: () => 4 });
      const seen: string[] = [];
      backup.mockImplementation(async (repo, request) => {
        calls.push({ repo, request });
        seen.push(`backup ${gate.closed(target.id)}`);
        return outcome();
      });
      forget.mockImplementation(async () => {
        seen.push(`forget ${gate.closed(target.id)}`);
        return { removed: 0, kept: 1 };
      });
      prune.mockImplementationOnce(async () => {
        seen.push(`prune ${gate.closed(target.id)}`);
        return { freedBytes: 1 };
      });
      usedBytes.mockImplementation(async () => {
        seen.push(`measure ${gate.closed(target.id)}`);
        return 1;
      });
      expect(await run(all, { gate })).toBe('ok');
      expect(seen).toEqual(['backup false', 'forget false', 'prune true', 'measure false']);
      expect(gate.closed(target.id)).toBe(false);

      seen.length = 0;
      due();
      prune.mockImplementationOnce(async () => {
        seen.push(`prune ${gate.closed(target.id)}`);
        throw new ResticError('prune', 'other', 1, 'kaputt');
      });
      expect(await run(all, { gate })).toBe('warning');
      expect(seen).toContain('prune true');
      expect(gate.closed(target.id)).toBe(false);
      // Without a gate (as before) the clean-up goes on as it did.
      due();
      expect(await run(all)).toBe('ok');
    });

    it('cleans up after the old states are removed and before the target is measured, with the stop signal', async () => {
      folder('Dokumente');
      expect(await run()).toBe('ok');
      expect(prune.mock.invocationCallOrder[0]!).toBeGreaterThan(forget.mock.invocationCallOrder[0]!);
      expect(prune.mock.invocationCallOrder[0]!).toBeLessThan(usedBytes.mock.invocationCallOrder[0]!);
      expect(check).toHaveBeenCalledTimes(2);
      expect(check.mock.invocationCallOrder[1]!).toBeGreaterThan(forget.mock.invocationCallOrder[0]!);
      expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: false, signal: expect.any(AbortSignal) });
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'info', code: 'pruned',
        data: { freedBytes: 3_200_000_000, durationSeconds: 1, targetName: 'Lokale Platte' }, detail: null,
      });
      // The calls of the clean-up abort with the stop signal, not with the run's.
      const signals = [unlock.mock.calls[1]![1]!.signal!, snapshots.mock.calls[0]![2]!, pruneSignal()];
      expect(new Set(signals).size).toBe(3);
      controller.abort();
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
      stopController.abort(ABORT_BY_STOP);
      expect(signals.map((signal) => signal.reason)).toEqual([ABORT_BY_STOP, ABORT_BY_STOP, ABORT_BY_STOP]);
    });

    it('records a clean-up that fails as a warning and keeps the backups in order', async () => {
      const a = folder('Dokumente');
      prune.mockRejectedValueOnce(new ResticError('prune', 'target_full', 1, 'Fatal: \u2026 no space left on device'));
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: 'prune_failed',
        data: { reason: 'target_full', targetName: 'Lokale Platte' }, detail: 'Fatal: \u2026 no space left on device' });
      expect(legacyState(items, a.id).lastResult).toBe('ok'); expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(usedBytes).toHaveBeenCalledTimes(1);
    });

    /** As the client: a call whose signal is aborted already does not start. */
    const refusedWhenAborted = (signal: AbortSignal | undefined, command: string): void => {
      if (signal?.aborted) throw new ResticError(command, 'cancelled', null, '');
    };

    it('goes on with a clean-up when \u201eAbbrechen\u201c comes during it', async () => {
      folder('Dokumente');
      targets.setUsedBytes(target.id, 777);
      const gate = held<{ freedBytes: number }>();
      prune.mockImplementationOnce(() => gate.promise);
      usedBytes.mockImplementation(async (_repo, signal) => {
        refusedWhenAborted(signal, 'stats');
        return 5000;
      });
      // The count before the clean-up finds what is expected; the one at the end finds more.
      snapshots.mockImplementation(async (_repo, _tags, signal) => {
        refusedWhenAborted(signal, 'snapshots');
        return statesOf(snapshots.mock.calls.length === 1 ? (targets.get(target.id)!.expectedStates ?? 0) : 20);
      });
      const result = run();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(pruneSignal().aborted).toBe(false);
      gate.release({ freedBytes: 5 });
      expect(await result).toBe('ok');
      expect(codes(runId)).not.toContain('cancelled');
      expect(codes(runId).at(-1)).toBe('pruned');
      expect(usedBytes).toHaveBeenCalledTimes(1);
      expect(targets.get(target.id)!.lastPrunedAt).toBe(START);
      // Measured and counted after the clean-up, although the cancel came during it.
      expect(targets.get(target.id)).toMatchObject({ usedBytes: 5000, expectedStates: 20 });
      expect(snapshots).toHaveBeenCalledTimes(2);
    });

    it('ends a measurement after a passed-over \u201eAbbrechen\u201c at a stop, as interrupted, and keeps the old values', async () => {
      folder('Dokumente');
      targets.setUsedBytes(target.id, 777);
      const gate = held<{ freedBytes: number }>();
      prune.mockImplementationOnce(() => gate.promise);
      // Ends only on its signal, as restic does.
      usedBytes.mockImplementation((_repo, signal) => new Promise((_resolve, reject) => {
        const cancelled = () => reject(new ResticError('stats', 'cancelled', null, ''));
        if (signal?.aborted) cancelled();
        else signal?.addEventListener('abort', cancelled, { once: true });
      }));
      const result = run();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      controller.abort();
      gate.release({ freedBytes: 5 });
      await vi.waitFor(() => expect(usedBytes).toHaveBeenCalledTimes(1));
      const expectedBefore = targets.get(target.id)!.expectedStates;
      expect(usedBytes.mock.calls[0]![1]!.aborted).toBe(false);
      stopController.abort(ABORT_BY_STOP);
      expect(await result).toBe('interrupted');
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: 'interrupted' });
      expect(codes(runId)).not.toContain('cancelled');
      expect(targets.get(target.id)).toMatchObject({ usedBytes: 777, expectedStates: expectedBefore });
      // The count after the clean-up's own: none.
      expect(snapshots).toHaveBeenCalledTimes(1);
    });

    /** As the queue stops: the run's own controller first, then the stop controller, both with the reason of a stop. */
    const stopAsTheQueueDoes = (): void => {
      controller.abort(ABORT_BY_STOP);
      stopController.abort(ABORT_BY_STOP);
    };

    it.each([
      ['by the stop signal alone', () => stopController.abort(ABORT_BY_STOP)],
      ['by both signals in the order of the queue', stopAsTheQueueDoes],
    ] as const)('ends as interrupted when the app stops during the clean-up, %s', async (_name, stop) => {
      folder('Dokumente');
      prune.mockImplementationOnce(untilAborted);
      const result = run();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      stop();
      expect(await result).toBe('interrupted');
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: 'interrupted' });
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('ends as interrupted when the app stops after \u201eAbbrechen\u201c during the clean-up', async () => {
      folder('Dokumente');
      let settled = false;
      prune.mockImplementationOnce(async (...args) => {
        try {
          return await untilAborted(...args);
        } finally {
          settled = true;
        }
      });
      const result = run();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(pruneSignal().aborted).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      stopController.abort(ABORT_BY_STOP);
      expect(await result).toBe('interrupted');
      expect(settled).toBe(true);
      expect(pruneSignal().reason).toBe(ABORT_BY_STOP);
      expect(codes(runId).slice(-1)).toEqual(['interrupted']);
      expect(codes(runId)).not.toContain('cancelled');
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
    });

    it.each([
      ['\u201eAbbrechen\u201c', 'cancelled', () => controller.abort()],
      ['the stop', 'interrupted', () => stopController.abort(ABORT_BY_STOP)],
      ['the stop, with both signals in the order of the queue,', 'interrupted', () => stopAsTheQueueDoes()],
    ] as const)('does not clean up when %s comes during the check', async (_name, result, abort) => {
      folder('Dokumente');
      const gate = held<typeof health>();
      check.mockResolvedValueOnce(health).mockImplementationOnce(() => gate.promise);
      const ended = run();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      abort();
      gate.release(health);
      expect(await ended).toBe(result);
      expect(unlock).toHaveBeenCalledTimes(1);   // only the one at the start of the run
      expect(prune).not.toHaveBeenCalled();
      expect(codes(runId)).not.toContain('pruned');
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: result });
      expect(usedBytes).not.toHaveBeenCalled();
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
    });

    it.each<[string, (a: Item) => void]>([
      ['the target is not reachable when the run begins', () => {
        check.mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
      }],
      ['there is no target', () => areas.setTargets('folders', [])],
      ['no entry is switched on', (a) => items.update(a.id, { enabled: false })],
      ['\u201eAbbrechen\u201c comes during the backup', () => backup.mockImplementationOnce(async () => {
        controller.abort();
        throw cancelledError();
      })],
      ['the app stops during the backup', () => backup.mockImplementationOnce(async () => {
        controller.abort(ABORT_BY_STOP);
        stopController.abort(ABORT_BY_STOP);
        throw cancelledError();
      })],
      ['\u201eAbbrechen\u201c comes during a backup that then ends well', () => backup.mockImplementationOnce(async () => {
        controller.abort();
        return outcome();
      })],
      ['the last clean-up was a day ago', () => targets.setLastPrunedAt(target.id, new Date(t.getTime() - 86_400_000).toISOString())],
    ])('does not clean up when %s', async (_case, arrange) => {
      const a = folder('Dokumente');
      arrange(a);
      await run();
      expect(prune).not.toHaveBeenCalled();
      expect(codes(runId).filter((code) => PRUNE_CODES.includes(code))).toEqual([]);
    });

    it('checks the target again before cleaning up', async () => {
      const a = folder('Dokumente');
      check.mockResolvedValueOnce(health).mockResolvedValueOnce({ reachable: false, freeBytes: null, totalBytes: null });
      expect(await run()).toBe('warning');
      expect(check).toHaveBeenCalledTimes(2);
      expect(prune).not.toHaveBeenCalled();
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'warning', code: 'prune_unreachable', data: { targetName: 'Lokale Platte', targetKind: 'local' }, detail: null,
      });
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      // Not the expected target any more: not measured either.
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('records a target that cannot be read again as a failed clean-up, and keeps the backups in order', async () => {
      const a = folder('Dokumente');
      // The first read after the thinning is the one before the clean-up.
      let broken = false;
      class Broken extends TargetStore {
        override get(id: string): Target | null {
          if (broken) {
            broken = false;
            throw new Error('Datenbank klemmt');
          }
          return super.get(id);
        }
      }
      forget.mockImplementationOnce(async () => {
        broken = true;
        return { removed: 3, kept: 13 };
      });
      expect(await run(all, { targets: new Broken(db, now) })).toBe('warning');
      expect(broken).toBe(false);
      expect(check).toHaveBeenCalledTimes(1);
      expect(prune).not.toHaveBeenCalled();
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'warning', code: 'prune_failed',
        data: { reason: 'other', targetName: 'Lokale Platte' }, detail: 'Error: Datenbank klemmt',
      });
      expect(codes(runId)).not.toContain('backup_failed');
      expect(legacyState(items, a.id).lastResult).toBe('ok');
    });

    it('cleans up only the target the run used', async () => {
      const other = targets.add({ name: 'Zweite Platte', kind: 'local', location: path.join(tmp, 'zweites'), repoId: 'b'.repeat(64) });
      areas.setTargets('folders', [other.id]);
      folder('Dokumente');
      expect(await run()).toBe('ok');
      expect(prune).toHaveBeenCalledTimes(1);
      expect(prune.mock.calls[0]![0]).toEqual(repoOf(other));
      expect(check).toHaveBeenLastCalledWith(other.id, controller.signal);
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(targets.get(other.id)!.lastPrunedAt).toBe(START);
      expect(steps(runId).at(-1)).toMatchObject({ code: 'pruned', data: { targetName: 'Zweite Platte' } });
    });

    it('limits repacking by the free space', async () => {
      folder('Dokumente');
      check.mockResolvedValue({ reachable: true, freeBytes: 10 * 1024 ** 3, totalBytes: 20 * 1024 ** 3 });
      expect(await run()).toBe('ok');
      expect(prune).toHaveBeenCalledWith(repoOf(target), { maxRepackMiB: 5120, maxUnusedPercent: 5 }, expect.any(AbortSignal));
    });

    it('tells the browsers that the target is being cleaned up', async () => {
      folder('Dokumente');
      const gate = held<{ freedBytes: number }>();
      prune.mockImplementationOnce(() => gate.promise);
      const result = run();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
      expect(hub.current()).toMatchObject({ id: runId, itemName: null, percent: null, cleanUpTarget: { id: target.id, name: 'Lokale Platte', startedAt: now().toISOString() } });
      gate.release({ freedBytes: 0 });
      expect(await result).toBe('ok');
      expect(hub.current()).toBeNull();
    });

    it('tells the browsers that the clean-up is over before the target is measured', async () => {
      folder('Dokumente');
      const gate = held<number>();
      usedBytes.mockImplementationOnce(() => gate.promise);
      const result = run();
      await vi.waitFor(() => expect(usedBytes).toHaveBeenCalledTimes(1));
      expect(prune).toHaveBeenCalledTimes(1);
      expect(hub.current()).toEqual({ id: runId, itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0 });
      gate.release(5000);
      expect(await result).toBe('ok');
      expect(hub.current()).toBeNull();
    });

    it('never removes every lock for a clean-up', async () => {
      folder('Dokumente');
      // Asked once, at the start of the run: what it says later does not count.
      const answers = [false, true];
      const removeAllLocks = vi.fn(() => answers.shift() ?? true);
      expect(await run(all, { removeAllLocks })).toBe('ok');
      expect(removeAllLocks).toHaveBeenCalledTimes(1);
      expect(unlock.mock.calls).toEqual([
        [repoOf(target), { all: false, signal: expect.any(AbortSignal) }],
        [repoOf(target), { all: false, signal: expect.any(AbortSignal) }],
      ]);
      expect(unlock.mock.invocationCallOrder[1]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
      expect(codes(runId).at(-1)).toBe('pruned');
    });

    describe('after the app may have removed every lock', () => {
      const MIN = 60_000;
      let settings: SettingsStore;
      /** Both as main.ts gives them, on the run's clock. */
      const window = (): Partial<RunnerDeps> => ({
        removeAllLocks: () => locksSuspect(settings, t),
        cleanUpHeldBack: () => cleanUpHeldBack(settings, t),
      });
      /** The window of an interrupted run ends `ms` after now; before now when negative. */
      const windowEnds = (ms: number): void => {
        settings.set(LOCKS_SUSPECT_SETTING, new Date(t.getTime() + ms).toISOString());
      };
      /** Nothing of a clean-up: no second check, no unlock for it, no prune, no step, no live event. */
      const noCleanUp = (): void => {
        expect(check).toHaveBeenCalledTimes(1);
        expect(unlock).toHaveBeenCalledTimes(1);
        expect(prune).not.toHaveBeenCalled();
        expect(codes(runId).filter((code) => PRUNE_CODES.includes(code))).toEqual([]);
        expect(runEvents().some((e) => e.run?.cleanUpTarget !== undefined)).toBe(false);
        expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      };

      beforeEach(() => {
        settings = new SettingsStore(db);
      });

      it('does not clean up inside the window, in which the run removed every lock at its start', async () => {
        folder('Dokumente');
        windowEnds(20 * MIN);
        expect(await run(all, window())).toBe('ok');
        expect(unlock).toHaveBeenCalledExactlyOnceWith(repoOf(target), { all: true, signal: expect.any(AbortSignal) });
        noCleanUp();
        expect(usedBytes).toHaveBeenCalledTimes(1);

        // Eleven minutes after the window the next run cleans up.
        advance(31 * MIN);
        expect(await run(all, window())).toBe('ok');
        expect(prune).toHaveBeenCalledTimes(1);
        expect(unlock).toHaveBeenLastCalledWith(repoOf(target), { all: false, signal: expect.any(AbortSignal) });
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(targets.get(target.id)!.lastPrunedAt).toBe(t.toISOString());
      });

      it('does not clean up when its clean-up would begin nine minutes after the window ended', async () => {
        const a = folder('Dokumente');
        windowEnds(-9 * MIN);
        expect(await run(all, window())).toBe('ok');
        // The window is over: the unlock at the start leaves the locks of others.
        expect(unlock).toHaveBeenCalledExactlyOnceWith(repoOf(target), { all: false, signal: expect.any(AbortSignal) });
        noCleanUp();
        expect(legacyState(items, a.id).lastResult).toBe('ok');
      });

      it('cleans up when its clean-up begins eleven minutes after the window ended', async () => {
        folder('Dokumente');
        windowEnds(-11 * MIN);
        expect(await run(all, window())).toBe('ok');
        expect(prune).toHaveBeenCalledTimes(1);
        expect(codes(runId).at(-1)).toBe('pruned');
      });

      it('asks when the clean-up would begin, not when the run began', async () => {
        folder('Dokumente');
        windowEnds(-9 * MIN);
        backup.mockImplementationOnce(changing(() => advance(2 * MIN)));
        expect(await run(all, window())).toBe('ok');
        expect(prune).toHaveBeenCalledTimes(1);
      });

      it('does not clean up when it cannot tell', async () => {
        folder('Dokumente');
        const broken = (): boolean => {
          throw new Error('Einstellungen weg');
        };
        expect(await run(all, { cleanUpHeldBack: broken })).toBe('ok');
        noCleanUp();
      });
    });

    it('does not clean up in a run in which a backup failed, which would throw away what it stored', async () => {
      const a = folder('Archiv');
      folder('Dokumente');
      backup.mockResolvedValueOnce(outcome()).mockRejectedValueOnce(new ResticError('backup', 'other', 1, 'Fatal: input/output error'));
      expect(await run()).toBe('error');
      expect(check).toHaveBeenCalledTimes(1);
      expect(prune).not.toHaveBeenCalled();
      expect(codes(runId).filter((code) => PRUNE_CODES.includes(code))).toEqual([]);
      expect(runEvents().some((e) => e.run?.cleanUpTarget !== undefined)).toBe(false);
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      // It stays due: the next run without a failure does it.
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(await run()).toBe('ok');
      expect(prune).toHaveBeenCalledTimes(1);
    });

    it('cleans up in a run in which a backup failed because the target is full', async () => {
      folder('Dokumente');
      backup.mockRejectedValueOnce(new ResticError('backup', 'target_full', 1, 'Fatal: no space left on device'));
      expect(await run()).toBe('error');
      expect(prune).toHaveBeenCalledTimes(1);
      expect(codes(runId).at(-1)).toBe('pruned');
    });

    describe('when states are missing at the target', () => {
      const expected = (): number | null => targets.get(target.id)!.expectedStates;

      it('does not clean up while two states are hidden, says so in every run, and cleans up once they are back', async () => {
        const entries = [folder('Archiv'), folder('Dokumente'), folder('Fotos')];
        targets.setExpectedStates(target.id, 10);
        forget.mockResolvedValue({ removed: 0, kept: 1 });
        // A disk of the share is not mounted: two of the states the target holds are not to be seen.
        let hidden = 2;
        snapshots.mockImplementation(async () => statesOf((expected() ?? 0) - hidden));

        expect(await run()).toBe('warning');
        expect(prune).not.toHaveBeenCalled();
        expect(steps(runId).at(-1)).toEqual({
          at: START, itemName: null, level: 'warning', code: 'prune_states_missing',
          data: { expected: 13, found: 11, targetName: 'Lokale Platte' }, detail: null,
        });
        for (const entry of entries) expect(legacyState(items, entry.id).lastResult).toBe('ok');
        // Measured as after a failed clean-up; the count at the end does not lower the number.
        expect(usedBytes).toHaveBeenCalledTimes(1);
        expect(targets.get(target.id)).toMatchObject({ lastPrunedAt: null, expectedStates: 13 });

        // The clean-up stays due: the next run says it again.
        expect(await run()).toBe('warning');
        expect(steps(runId).at(-1)).toMatchObject({ code: 'prune_states_missing', data: { expected: 16, found: 14 } });
        expect(prune).not.toHaveBeenCalled();

        // The disk is back.
        hidden = 0;
        expect(await run()).toBe('ok');
        expect(prune).toHaveBeenCalledTimes(1);
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(targets.get(target.id)).toMatchObject({ lastPrunedAt: START, expectedStates: 19 });
      });

      it('passes over a cancel that comes during the count', async () => {
        folder('Dokumente');
        targets.setExpectedStates(target.id, 10);
        const gate = held<SnapshotInfo[]>();
        snapshots.mockImplementationOnce(() => gate.promise);
        const result = run();
        await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(1));
        controller.abort();
        gate.release(statesOf(5));
        expect(await result).toBe('warning');
        expect(codes(runId)).not.toContain('cancelled');
        expect(codes(runId).at(-1)).toBe('prune_states_missing');
        expect(prune).not.toHaveBeenCalled();
      });
    });

    describe('in the app\'s own normal life', () => {
      /** The states the target holds: each stored backup adds one, each forget takes off what it removed. */
      let held: number;
      /** What each forget removes, in turn; 0 after the list. */
      let removals: number[];
      const missing = (): string[] => codes(runId).filter((code) => code === 'prune_states_missing');

      beforeEach(() => {
        held = 0;
        removals = [];
        backup.mockImplementation(async (repo, request) => {
          calls.push({ repo, request });
          held += 1;
          return outcome();
        });
        forget.mockImplementation(async () => {
          const removed = removals.shift() ?? 0;
          held -= removed;
          return { removed, kept: held };
        });
        snapshots.mockImplementation(async () => statesOf(held));
      });

      it('cleans up a new target at once, and a week later after a thinning that removed two states', async () => {
        folder('Archiv');
        folder('Dokumente');
        folder('Fotos');
        expect(await run()).toBe('ok');
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(targets.get(target.id)!.expectedStates).toBe(3);

        advance(7 * 86_400_000);
        removals = [2];
        expect(await run()).toBe('ok');
        expect(missing()).toEqual([]);
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(prune).toHaveBeenCalledTimes(2);
        expect([held, targets.get(target.id)!.expectedStates]).toEqual([4, 4]);
      });

      it('cleans up after a run that was cancelled after its second of three backups', async () => {
        folder('Archiv');
        folder('Dokumente');
        folder('Fotos');
        held = 5;
        targets.setExpectedStates(target.id, 5);
        targets.setLastPrunedAt(target.id, START);
        backup.mockImplementationOnce(changing(() => (held += 1))).mockImplementationOnce(changing(() => {
          held += 1;
          controller.abort();
        }));
        expect(await run()).toBe('cancelled');
        expect([held, targets.get(target.id)!.expectedStates]).toEqual([7, 7]);

        controller = new AbortController();
        db.prepare('update targets set last_pruned_at = null where id = ?').run(target.id);
        expect(await run()).toBe('ok');
        expect(missing()).toEqual([]);
        expect(codes(runId).at(-1)).toBe('pruned');
      });

      it('cleans up after a backup that ended incomplete and stored a state', async () => {
        folder('Dokumente');
        held = 5;
        targets.setExpectedStates(target.id, 5);
        backup.mockImplementationOnce(async () => {
          held += 1;
          return outcome({ complete: false, unreadable: ['/x/a'] });
        });
        expect(await run()).toBe('warning');
        expect(missing()).toEqual([]);
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(targets.get(target.id)!.expectedStates).toBe(6);
      });

      it('cleans up a target that holds states from before the update, whose number is not known', async () => {
        folder('Dokumente');
        held = 20;
        removals = [4];
        expect(await run()).toBe('ok');
        expect(missing()).toEqual([]);
        expect(codes(runId).at(-1)).toBe('pruned');
        expect(targets.get(target.id)!.expectedStates).toBe(17);
      });
    });

    it('stores when the clean-up began, not when it ended', async () => {
      t = new Date('2026-12-08T02:05:00.000Z');
      folder('Dokumente');
      prune.mockImplementationOnce(async () => {
        advance(15 * 60_000);
        return { freedBytes: 1 };
      });
      expect(await run()).toBe('ok');
      expect(targets.get(target.id)!.lastPrunedAt).toBe('2026-12-08T02:05:00.000Z');
      expect(steps(runId).at(-1)).toMatchObject({ code: 'pruned', data: { durationSeconds: 900 } });
    });
  });

  describe('its time limits', () => {
    const notReachable = { reachable: false, freeBytes: null, totalBytes: null };
    const health = { reachable: true, freeBytes: 1000, totalBytes: 2000 };
    /** Never cleaned up: the clean-up is due. */
    const due = (): void => {
      db.prepare('update targets set last_pruned_at = null where id = ?').run(target.id);
    };
    /** The limits of the server, but `ms` for `call`. */
    const limitsWith = (call: TargetCall, ms: number): Limits => testLimits({
      of: (c, k) => (c === call ? ms : LIMITS.of(c, k)),
      fileAccessMs: 1_000,
    });
    /** A check that answers only when its signal aborts, as the service does then: not reachable, no limit. */
    const checkUntilAborted: TargetService['check'] = (_id, signal) =>
      new Promise((resolve) => signal!.addEventListener('abort', () => resolve(notReachable), { once: true }));
    /**
     * A restic call that ends only on its signal, as the client ends it: `timed_out` with the limit when the limit
     * struck, `cancelled` for any other reason.
     */
    const untilItsSignal = (command: string, signal: AbortSignal | undefined): Promise<never> =>
      new Promise((_resolve, reject) => {
        const end = (): void => {
          const limit = limitStruck(signal);
          reject(limit === null ? new ResticError(command, 'cancelled', null, '') : new ResticError(command, 'timed_out', null, '', limit));
        };
        if (signal?.aborted) end();
        else signal?.addEventListener('abort', end, { once: true });
      });
    /** Holds every `fsp.stat` of `held` until the returned release; other paths go through at once. */
    const holdStat = (held: string): (() => void) => {
      const real = fsp.stat as (...args: unknown[]) => Promise<unknown>;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(fsp, 'stat').mockImplementation((async (...args: unknown[]) => {
        if (args[0] === held) await gate;
        return real.apply(fsp, args);
      }) as never);
      return release;
    };

    it('ends a run whose target does not answer in time, says so for each entry, and calls nothing at the target', async () => {
      folder('Dokumente'); folder('Fotos');
      check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 60_000 });
      expect(await run()).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code, s.data])).toEqual([
        ['Dokumente', 'target_unreachable', { reason: 'timed_out', limitSeconds: 60, targetName: 'Lokale Platte', targetKind: 'local' }],
        ['Fotos', 'target_unreachable', { reason: 'timed_out', limitSeconds: 60, targetName: 'Lokale Platte', targetKind: 'local' }],
      ]);
      for (const call of [unlock, backup, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
    });

    it("gives the check of the target at the start the limit of a run's check, and the step names it", async () => {
      folder('Dokumente');
      const limits = limitsWith('runCheck', 1_000);
      // As the service: the limit it was asked for, or the caller's signal; not reachable, with the limit that struck.
      check.mockImplementationOnce((_id, signal, options) => new Promise((resolve) => {
        const limit = limitSignal(limits.of(options?.limit ?? 'check', 'local'), signal);
        limit.addEventListener('abort', () => {
          const struck = limitStruck(limit);
          resolve(struck === null ? notReachable : { ...notReachable, timedOutAfterMs: struck });
        }, { once: true });
      }));
      expect(await run(all, { limits })).toBe('error');
      expect(check).toHaveBeenCalledWith(target.id, controller.signal, { limit: 'runCheck' });
      expect(steps(runId).map((s) => [s.code, s.data])).toEqual([
        ['target_unreachable', { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte', targetKind: 'local' }],
      ]);
      for (const call of [unlock, backup]) expect(call).not.toHaveBeenCalled();
    });

    it('writes one line when the check of the target at the start runs out of time', async () => {
      folder('Dokumente'); folder('Fotos');
      const lines: string[] = [];
      check.mockResolvedValueOnce({ ...notReachable, timedOutAfterMs: 120_000 });
      expect(await run(all, { log: (line) => lines.push(line) })).toBe('error');
      expect(lines).toEqual(['Zeitgrenze: Prüfung des Ziels nach 120 s aufgegeben']);
    });

    it.each([
      ['cancelled', () => controller.abort()],
      ['interrupted', () => {
        stopController.abort(ABORT_BY_STOP);
        controller.abort(ABORT_BY_STOP);
      }],
    ] as const)('writes no line when the check of the target ends at a cancel or a stop: %s', async (result, abort) => {
      folder('Dokumente');
      const lines: string[] = [];
      check.mockImplementationOnce(checkUntilAborted);
      const ended = run(all, { log: (line) => lines.push(line) });
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      abort();
      expect(await ended).toBe(result);
      expect(lines).toEqual([]);
    });

    it.each([
      ['cancelled', () => controller.abort()],
      ['interrupted', () => {
        stopController.abort(ABORT_BY_STOP);
        controller.abort(ABORT_BY_STOP);
      }],
    ] as const)('ends a run at once when \u201eAbbrechen\u201c comes during the check of the target: %s', async (result, abort) => {
      const a = folder('Dokumente');
      folder('Fotos');
      check.mockImplementationOnce(checkUntilAborted);
      const ended = run();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      abort();
      expect(await ended).toBe(result);
      expect(codes(runId)).toEqual([result]);
      expect(steps(runId)[0]).toMatchObject({ itemName: null, level: 'warning' });
      expect(legacyState(items, a.id).lastResult).toBeNull();
      for (const call of [unlock, backup, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
    });

    it('treats an unlock that does not answer at the start like a target that does not answer', async () => {
      folder('Dokumente'); folder('Fotos');
      unlock.mockRejectedValueOnce(new ResticError('unlock', 'timed_out', null, '', 120_000));
      expect(await run()).toBe('error');
      expect(steps(runId).map((s) => [s.itemName, s.code, s.level, s.data])).toEqual([
        ['Dokumente', 'target_unreachable', 'error', { reason: 'timed_out', limitSeconds: 120, targetName: 'Lokale Platte', targetKind: 'local' }],
        ['Fotos', 'target_unreachable', 'error', { reason: 'timed_out', limitSeconds: 120, targetName: 'Lokale Platte', targetKind: 'local' }],
      ]);
      for (const call of [backup, forget, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
    });

    it('ends as cancelled when \u201eAbbrechen\u201c comes while an unlock at the start that ran out of time still ends', async () => {
      folder('Dokumente'); folder('Fotos');
      // The limit struck first; the cancel came while the client still waited for restic to end.
      unlock.mockImplementationOnce(async () => {
        controller.abort();
        throw new ResticError('unlock', 'timed_out', null, '', 120_000);
      });
      expect(await run()).toBe('cancelled');
      expect(steps(runId).map((s) => [s.itemName, s.code])).toEqual([[null, 'cancelled']]);
      for (const call of [backup, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
    });

    it('gives the unlock at the start the limit of an unlock', async () => {
      folder('Dokumente');
      unlock.mockImplementationOnce((_repo, opts) => untilItsSignal('unlock', opts?.signal));
      expect(await run(all, { limits: limitsWith('unlock', 500) })).toBe('error');
      expect(steps(runId).map((s) => [s.code, s.data])).toEqual([
        ['target_unreachable', { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte', targetKind: 'local' }],
      ]);
      expect(backup).not.toHaveBeenCalled();
    });

    it('gives each forget the limit of a forget', async () => {
      folder('Dokumente');
      forget.mockImplementationOnce((_repo, _request, signal) => untilItsSignal('forget', signal));
      expect(await run(all, { limits: limitsWith('forget', 500) })).toBe('warning');
      expect(steps(runId).at(-1)).toMatchObject({ code: 'retention_failed', data: { reason: 'timed_out', limitSeconds: 1 } });
    });

    it('gives the count at the end the limit of a count', async () => {
      folder('Dokumente');
      targets.setExpectedStates(target.id, 10);
      let ended: unknown = null;
      snapshots.mockImplementationOnce((_repo, _tags, signal) => untilItsSignal('snapshots', signal).catch((err: unknown) => {
        ended = err;
        throw err;
      }));
      expect(await run(all, { limits: limitsWith('countStates', 500) })).toBe('ok');
      expect(ended).toMatchObject({ kind: 'timed_out', limitMs: 500 });
      // 10 + 1 - 3: the count changed nothing.
      expect(targets.get(target.id)!.expectedStates).toBe(8);
    });

    it('ends \u201eAbbrechen\u201c during the unlock at the start', async () => {
      folder('Dokumente');
      unlock.mockImplementationOnce((_repo, opts) => untilItsSignal('unlock', opts?.signal));
      const ended = run();
      await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(await ended).toBe('cancelled');
      expect(codes(runId)).toEqual(['cancelled']);
      expect(backup).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('fails an entry whose backup went silent and goes on with the next', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      due();
      backup.mockRejectedValueOnce(new ResticError('backup', 'stalled', null, 'restic: still', 900_000));
      expect(await run()).toBe('error');
      expect(steps(runId)[1]).toEqual({
        at: START, itemName: 'Dokumente', level: 'error', code: 'backup_failed',
        data: { reason: 'stalled', limitSeconds: 900, targetName: 'Lokale Platte' }, detail: 'restic: still',
      });
      expect([legacyState(items, a.id).lastResult, legacyState(items, b.id).lastResult]).toEqual(['error', 'ok']);
      expect(backup.mock.calls.map((call) => call[4])).toEqual([900_000, 900_000]);
      // A first upload has stored packs already, which a clean-up would throw away.
      expect(prune).not.toHaveBeenCalled();
    });

    it('gives each backup the silence of its target as stored right before it', async () => {
      folder('Dokumente');
      folder('Fotos');
      const silenceMs = vi.fn((where: { uploadLimitMbit: number | null }) => (where.uploadLimitMbit === null ? 900_000 : 1_073_742));
      // The upload limit changes during the first backup: the second takes the target as stored now.
      backup.mockImplementationOnce(async () => {
        targets.setUploadLimit(target.id, 1);
        return outcome();
      });
      expect(await run(all, { limits: testLimits({ silenceMs }) })).toBe('ok');
      expect(backup.mock.calls.map((call) => call[4])).toEqual([900_000, 1_073_742]);
      expect(silenceMs.mock.calls.map(([where]) => where.uploadLimitMbit)).toEqual([null, 1]);
    });

    it('fails an entry whose folder does not answer in time and still cleans up', async () => {
      const a = folder('Dokumente');
      const b = folder('Fotos');
      due();
      const release = holdStat(a.ref);
      try {
        expect(await run(all, { limits: limitsWith('folderCheck', 1_000) })).toBe('error');
      } finally {
        release();
      }
      expect(steps(runId).slice(0, 2)).toEqual([
        { at: START, itemName: 'Dokumente', level: 'info', code: 'backup_started', data: { targetName: 'Lokale Platte' }, detail: null },
        { at: START, itemName: 'Dokumente', level: 'error', code: 'backup_failed', data: { reason: 'timed_out', limitSeconds: 1, targetName: 'Lokale Platte' }, detail: null },
      ]);
      expect(legacyState(items, a.id).lastResult).toBe('error');
      expect(calls.map((call) => call.request.paths)).toEqual([[b.ref]]);
      expect(legacyState(items, b.id).lastResult).toBe('ok');
      // Nothing was stored for the folder: the clean-up throws nothing away.
      expect(prune).toHaveBeenCalledTimes(1);
      expect(codes(runId).at(-1)).toBe('pruned');
      // The given-up check ends once the disk answers.
      await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
    });

    it('writes one line, without a path or a name, when the check of a folder runs out of time', async () => {
      const a = folder('Dokumente');
      folder('Fotos');
      const lines: string[] = [];
      const release = holdStat(a.ref);
      try {
        expect(await run(all, { limits: limitsWith('folderCheck', 1_000), log: (line) => lines.push(line) })).toBe('error');
      } finally {
        release();
      }
      expect(lines).toEqual(['Zeitgrenze: Prüfung eines Ordners nach 1 s aufgegeben']);
      await vi.waitFor(() => expect(hangingFileCalls()).toBe(0));
    });

    it.each([
      ['cancelled', undefined],
      ['interrupted', ABORT_BY_STOP],
    ] as const)('ends the entry as %s when the abort comes during the check of its folder', async (result, reason) => {
      const a = folder('Dokumente');
      folder('Fotos');
      const lines: string[] = [];
      const release = holdStat(a.ref);
      try {
        const ended = run(all, { log: (line) => lines.push(line) });
        await vi.waitFor(() => expect(fsp.stat).toHaveBeenCalledWith(a.ref));
        controller.abort(reason);
        expect(await ended).toBe(result);
      } finally {
        release();
      }
      expect(steps(runId).map((s) => [s.itemName, s.code, s.level])).toEqual([
        ['Dokumente', 'backup_started', 'info'], ['Dokumente', result, 'warning'],
      ]);
      // A cancel or a stop is no limit: no line.
      expect(lines).toEqual([]);
      expect(legacyState(items, a.id).lastResult).toBeNull();
      for (const call of [backup, forget, usedBytes]) expect(call).not.toHaveBeenCalled();
    });

    it('does not remove more, clean up or measure after a forget that does not answer', async () => {
      const a = folder('Dokumente');
      folder('Fotos');
      due();
      targets.setExpectedStates(target.id, 10);
      forget.mockRejectedValueOnce(new ResticError('forget', 'timed_out', null, '', 300_000));
      expect(await run()).toBe('warning');
      expect(steps(runId).filter((s) => s.code === 'retention_failed')).toEqual([
        { at: START, itemName: null, level: 'warning', code: 'retention_failed', data: { reason: 'timed_out', limitSeconds: 300, targetName: 'Lokale Platte' }, detail: '' },
      ]);
      expect(forget).toHaveBeenCalledTimes(1);
      for (const call of [prune, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      // It may have removed states: nothing is taken off the number, two backups are added.
      expect(targets.get(target.id)!.expectedStates).toBe(12);
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
    });

    it('stops measuring \u201eBelegt\u201c at its limit and keeps the old value', async () => {
      folder('Dokumente');
      targets.setUsedBytes(target.id, 777);
      usedBytes.mockImplementation((_repo, signal) => untilItsSignal('stats', signal));
      expect(await run(all, { limits: limitsWith('measureUsed', 50) })).toBe('ok');
      expect(usedBytes).toHaveBeenCalledTimes(1);
      expect(targets.get(target.id)!.usedBytes).toBe(777);
      expect(snapshots).not.toHaveBeenCalled();
      expect(codes(runId)).toEqual(['backup_started', 'backup_done', 'states_removed']);
    });

    it('stops measuring when \u201eAbbrechen\u201c comes during it, and the run keeps its result', async () => {
      folder('Dokumente');
      targets.setUsedBytes(target.id, 777);
      usedBytes.mockImplementation((_repo, signal) => untilItsSignal('stats', signal));
      const ended = run();
      await vi.waitFor(() => expect(usedBytes).toHaveBeenCalledTimes(1));
      controller.abort();
      expect(usedBytes.mock.calls[0]![1]!.aborted).toBe(true);
      expect(await ended).toBe('ok');
      expect(codes(runId)).not.toContain('cancelled');
      expect(targets.get(target.id)!.usedBytes).toBe(777);
      // The count ends at once too.
      expect(snapshots).not.toHaveBeenCalled();
    });

    it('records a clean-up that ran out of time as a warning and keeps it due', async () => {
      const a = folder('Dokumente');
      due();
      prune.mockRejectedValueOnce(new ResticError('prune', 'timed_out', null, '', 7_414_749));
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'warning', code: 'prune_timed_out',
        data: { targetName: 'Lokale Platte', limitSeconds: 7415 }, detail: null,
      });
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('records a check before the clean-up that ran out of time', async () => {
      folder('Dokumente');
      due();
      check.mockResolvedValueOnce(health).mockResolvedValueOnce({ ...notReachable, timedOutAfterMs: 60_000 });
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'warning', code: 'prune_unreachable',
        data: { targetName: 'Lokale Platte', targetKind: 'local', reason: 'timed_out', limitSeconds: 60 }, detail: null,
      });
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(prune).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it.each([
      ['an unlock', () => unlock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ResticError('unlock', 'timed_out', null, '', 120_000))],
      ['a count', () => snapshots.mockRejectedValueOnce(new ResticError('snapshots', 'timed_out', null, '', 120_000))],
    ] as const)('records %s before the clean-up that ran out of time', async (_name, arrange) => {
      const a = folder('Dokumente');
      due();
      arrange();
      expect(await run()).toBe('warning');
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'warning', code: 'prune_failed',
        data: { reason: 'timed_out', limitSeconds: 120, targetName: 'Lokale Platte' }, detail: '',
      });
      expect(legacyState(items, a.id).lastResult).toBe('ok');
      expect(prune).not.toHaveBeenCalled();
      expect(usedBytes).not.toHaveBeenCalled();
    });

    it('ends a hanging check before the clean-up at \u201eAbbrechen\u201c', async () => {
      folder('Dokumente');
      due();
      check.mockResolvedValueOnce(health).mockImplementationOnce(checkUntilAborted);
      const ended = run();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      controller.abort();
      expect(await ended).toBe('cancelled');
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(prune).not.toHaveBeenCalled();
      expect(steps(runId).at(-1)).toMatchObject({ itemName: null, level: 'warning', code: 'cancelled' });
      expect(usedBytes).not.toHaveBeenCalled();
      expect(targets.get(target.id)!.lastPrunedAt).toBeNull();
    });
  });

  // Two targets: 'Lokale Platte' (local) and 'Storage Box' (storagebox); Fotos ticks both, Dokumente only the local one.
  // The pair of Fotos and Storage Box is made with firstComplete: true (otherwise it would stand at the end of the run as a
  // first upload).
  describe('over pairs of folders and targets', () => {
    const BOX = 'rclone:ziel:unraid-backup';
    const boxSettings = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
    let local: Target;
    let box: Target;
    let fotos: Item;
    let dokumente: Item;
    const reachable = { reachable: true, freeBytes: 1000, totalBytes: 2000 };

    /** The target whose access gives `repo`. */
    const targetAt = (repo: RepoAccess): Target | undefined =>
      repo.location === BOX ? targets.get(box.id) ?? undefined : targets.list().find((where) => where.location === repo.location);
    /** A target made a second after the others, so the order of the run is fixed. */
    const later = (name: string, kind: 'local' | 'storagebox', ms = 1000): Target => {
      const store = new TargetStore(db, () => new Date(new Date(START).getTime() + ms));
      return kind === 'local'
        ? store.add({ name, kind, location: path.join(tmp, name), repoId: name.padEnd(64, '0') })
        : store.add({ name, kind, repoId: name.padEnd(64, '0'), settings: boxSettings });
    };
    /** Which folder went where, by the calls of `backup` or `forget`. */
    const backedUp = (): [string, string][] => backup.mock.calls.map(([repo, request]) => [request.tags[1]!, repo.location]);
    /** The places of the calls of a stand-in of restic. */
    const where = (calls: { 0: RepoAccess }[]): string[] => calls.map((call) => call[0].location);
    const run = (scope: RunScope, trigger: RunTrigger, patch: Partial<RunnerDeps> = {}) => {
      runId = runs.add(trigger, scope);
      return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
    };
    const due = (where: Target): void => {
      db.prepare('update targets set last_pruned_at = null where id = ?').run(where.id);
    };

    beforeEach(() => {
      local = target;
      due(local);
      box = later('Storage Box', 'storagebox');
      fotos = folder('Fotos');
      items.update(fotos.id, { targetIds: [local.id, box.id] });
      dokumente = folder('Dokumente');
      pairs.ensure(fotos.id, box.id);
      pairs.update(fotos.id, box.id, { firstComplete: true, lastResult: 'ok' });
      // As the target service gives it: a target over the internet goes through rclone, with its upload limit.
      access.mockImplementation((where) => (where.kind === 'storagebox'
        ? {
          location: BOX, passwordFile: path.join(configDir, 'pw'),
          ...(where.uploadLimitMbit === null ? {} : { limitUploadKib: uploadLimitKib(where.uploadLimitMbit) }),
        }
        : repoOf(where)));
      snapshots.mockImplementation(async (repo) => statesOf(targetAt(repo)?.expectedStates ?? 0));
    });

    it('backs each folder up into each of its targets, the house first, and thins each pair by its own numbers', async () => {
      items.update(fotos.id, { retention: { daily: 14, weekly: 8, monthly: 24 } });
      targets.setRetention(box.id, { daily: 3, weekly: 0, monthly: 0 });
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(backup.mock.calls.map(([repo, request]) => [request.tags[1], repo.location])).toEqual([
        [`item-${fotos.id}`, local.location], [`item-${fotos.id}`, 'rclone:ziel:unraid-backup'], [`item-${dokumente.id}`, local.location],
      ]);
      expect(forget.mock.calls.map(([repo, request]) => [repo.location, request.tags, request.keep])).toEqual([
        [local.location, ['kind-folder', `item-${fotos.id}`], { daily: 14, weekly: 8, monthly: 24 }],
        [local.location, ['kind-folder', `item-${dokumente.id}`], { daily: 7, weekly: 4, monthly: 12 }],
        ['rclone:ziel:unraid-backup', ['kind-folder', `item-${fotos.id}`], { daily: 14, weekly: 8, monthly: 24 }],
      ]);
      // Each pair has its own row; the run counts pairs.
      expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok', firstComplete: true, lastSnapshotId: 'snap-1' });
      expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
      expect(pairs.get(dokumente.id, local.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
      expect(pairs.get(dokumente.id, box.id)).toBeNull();
      expect(runs.get(runId)).toMatchObject({ itemCount: 3, areas: ['folders'] });
    });

    it('cleans up a target in the house after \u201eJetzt sichern\u201c, one over the internet only in its own scheduled run (Regel A)', async () => {
      await run({ kind: 'all' }, 'manual');
      expect(prune.mock.calls.map(([repo]) => repo.location)).toEqual([local.location]);
      prune.mockClear(); targets.setLastPrunedAt(local.id, '2000-01-01T00:00:00.000Z');
      await run({ kind: 'target', targetId: box.id }, 'schedule');
      expect(prune.mock.calls.map(([repo, opts]) => [repo.location, opts.maxUnusedPercent])).toEqual([['rclone:ziel:unraid-backup', 10]]);
    });

    it('backs up into the other targets when one is not reachable', async () => {
      pairs.remove(fotos.id, box.id);
      check.mockImplementation(async (id) => (id === box.id ? { reachable: false, freeBytes: null, totalBytes: null } : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.code === 'target_unreachable')).toEqual([{
        at: START, itemName: 'Fotos', level: 'error', code: 'target_unreachable',
        data: { targetName: 'Storage Box', targetKind: 'storagebox' }, detail: null,
      }]);
      expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'error', firstComplete: false });
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      for (const calls of [unlock.mock.calls, backup.mock.calls, forget.mock.calls, prune.mock.calls, usedBytes.mock.calls, snapshots.mock.calls]) {
        expect(where(calls)).not.toContain(BOX);
      }
      expect(where(prune.mock.calls)).toEqual([local.location]);
      expect(codes(runId).at(-1)).toBe('pruned');
    });

    it('makes the pair row of a target that is not reachable before its step, so a failing log leaves none without', async () => {
      pairs.remove(fotos.id, box.id);
      check.mockImplementation(async (id) => (id === box.id ? { reachable: false, freeBytes: null, totalBytes: null } : reachable));
      /** A log store that fails for good from the step target_unreachable on. */
      class Failing extends RunStore {
        broken = false;

        override addStep(...args: Parameters<RunStore['addStep']>): boolean {
          if (args[1].code === 'target_unreachable') this.broken = true;
          if (this.broken) throw new Error('Datenbank weg');
          return super.addStep(...args);
        }
      }
      await run({ kind: 'item', itemId: fotos.id }, 'manual', { runs: new Failing(db, now) });
      expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'error', firstComplete: false });
    });

    it('creates the pair row before restic starts', async () => {
      pairs.remove(fotos.id, box.id);
      let seen: unknown = 'not called';
      backup.mockImplementation(async (repo) => {
        if (repo.location !== BOX) return outcome();
        seen = pairs.get(fotos.id, box.id);
        throw new ResticError('backup', 'other', 1, 'Fatal: unable to open repository');
      });
      expect(await run({ kind: 'item', itemId: fotos.id }, 'manual')).toBe('error');
      expect(seen).not.toBeNull();
      expect(seen).toMatchObject({ lastResult: null, firstComplete: false });
      expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'error', firstComplete: false, lastSuccessAt: null });
      // What restic printed for a target over the internet can quote its address: the step keeps only the reason.
      expect(steps(runId).find((s) => s.code === 'backup_failed')).toMatchObject({
        itemName: 'Fotos', data: { reason: 'other', targetName: 'Storage Box' }, detail: null,
      });
    });

    it('does not clean up the target whose backup failed, but the other', async () => {
      const second = later('Zweite Platte', 'local');
      items.update(dokumente.id, { targetIds: [local.id, second.id] });
      backup.mockImplementation(async (repo) => {
        if (repo.location === second.location) throw new ResticError('backup', 'other', 1, 'Fatal: input/output error');
        return outcome();
      });
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(where(prune.mock.calls)).toEqual([local.location]);
      expect(targets.get(second.id)!.lastPrunedAt).toBeNull();
    });

    it('passes over a pair whose target was removed during the run', async () => {
      backup.mockImplementationOnce(changing(() => targets.remove(box.id)));
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(steps(runId).filter((s) => s.data.targetName === 'Storage Box')).toEqual([]);
      for (const calls of [backup.mock.calls, forget.mock.calls, prune.mock.calls, usedBytes.mock.calls, snapshots.mock.calls]) {
        expect(where(calls)).not.toContain(BOX);
      }
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      expect(runs.get(runId)).toMatchObject({ result: 'ok', itemCount: 3 });
    });

    it('still backs a folder up into a target it unticks during the run', async () => {
      backup.mockImplementationOnce(changing(() => items.update(fotos.id, { targetIds: [local.id] })));
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(backedUp()).toEqual([
        [`item-${fotos.id}`, local.location], [`item-${fotos.id}`, BOX], [`item-${dokumente.id}`, local.location],
      ]);
    });

    it('holds thinning in every target of a folder that shrank', async () => {
      items.setSourceState(fotos.id, { lastSizeBytes: 100_000_000 });
      backup.mockImplementation(async (_repo, request) => outcome(request.tags[1] === `item-${fotos.id}` ? { totalBytes: 1 } : {}));
      expect(await run({ kind: 'all' }, 'manual')).toBe('warning');
      expect(forget.mock.calls.map(([repo, request]) => [repo.location, request.tags[1]])).toEqual([[local.location, `item-${dokumente.id}`]]);
      expect(steps(runId).filter((s) => s.code === 'retention_paused')).toEqual([{
        at: START, itemName: 'Fotos', level: 'warning', code: 'retention_paused',
        data: { sizeBytes: 1, previousBytes: 100_000_000, targetName: 'Lokale Platte' }, detail: null,
      }]);
      expect(items.sourceState(fotos.id)).toEqual({ lastSizeBytes: 1, holdBytes: 100_000_000 });
      // Both pairs are warnings only for the hold.
      expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'warning', lastWarning: null });
      expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'warning', lastWarning: null });
    });

    it('does not thin a folder whose hold ended in this run', async () => {
      items.setSourceState(fotos.id, { lastSizeBytes: 1, holdBytes: 100_000_000 });
      backup.mockImplementation(async (_repo, request) => outcome(request.tags[1] === `item-${fotos.id}` ? { totalBytes: 60_000_000 } : {}));
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(forget.mock.calls.map(([, request]) => request.tags[1])).toEqual([`item-${dokumente.id}`]);
      expect(codes(runId)).not.toContain('retention_paused');
      expect(items.sourceState(fotos.id)).toEqual({ lastSizeBytes: 60_000_000, holdBytes: null });
      // The next run thins it again, in both targets.
      forget.mockClear();
      expect(await run({ kind: 'item', itemId: fotos.id }, 'manual')).toBe('ok');
      expect(forget.mock.calls.map(([repo]) => repo.location)).toEqual([local.location, BOX]);
    });

    it('never cleans up in a run of the scope uploads, and a target over the internet with a begun first upload not even by hand', async () => {
      const begin = (): void => {
        pairs.update(fotos.id, box.id, { firstComplete: false });
        pairs.setUpload(fotos.id, box.id, { doneBytes: 1_000_000 });
      };
      // A target in the house is not held back by it: the button Jetzt sichern cleans it up.
      begin();
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(where(prune.mock.calls)).toEqual([local.location]);

      // The run uploads continues the first upload only, and cleans up nothing.
      begin();
      prune.mockClear();
      expect(await run({ kind: 'uploads' }, 'resume')).toBe('ok');
      expect(backedUp().at(-1)).toEqual([`item-${fotos.id}`, BOX]);
      expect(prune).not.toHaveBeenCalled();
      expect(codes(runId)).not.toContain('prune_deferred');

      // The scheduled run of the box, while the first upload stays unfinished (its disk is not there tonight).
      begin();
      fs.rmSync(fotos.ref, { recursive: true });
      expect(await run({ kind: 'target', targetId: box.id }, 'schedule')).toBe('error');
      expect(prune).not.toHaveBeenCalled();
      expect(steps(runId).at(-1)).toEqual({
        at: START, itemName: null, level: 'info', code: 'prune_deferred', data: { targetName: 'Storage Box' }, detail: null,
      });
      // Measured and counted all the same.
      expect(where(usedBytes.mock.calls).at(-1)).toBe(BOX);
    });

    it('prunes only after the count, and not at all when states are missing at that target', async () => {
      const second = later('Zweite Platte', 'local');
      items.update(dokumente.id, { targetIds: [local.id, second.id] });
      targets.setExpectedStates(second.id, 4);
      forget.mockResolvedValue({ removed: 0, kept: 1 });
      snapshots.mockImplementation(async (repo) =>
        statesOf(repo.location === second.location ? 3 : targetAt(repo)?.expectedStates ?? 0));
      expect(await run({ kind: 'all' }, 'manual')).toBe('warning');
      expect(steps(runId).filter((s) => s.code === 'prune_states_missing')).toEqual([{
        at: START, itemName: null, level: 'warning', code: 'prune_states_missing',
        data: { expected: 5, found: 3, targetName: 'Zweite Platte' }, detail: null,
      }]);
      expect(where(prune.mock.calls)).toEqual([local.location]);
      // The count of each target comes before its prune.
      const countAtLocal = snapshots.mock.calls.findIndex(([repo]) => repo.location === local.location);
      expect(snapshots.mock.invocationCallOrder[countAtLocal]!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
    });

    it('takes 10 GiB of repacking for a target over the internet without known free space', async () => {
      check.mockImplementation(async (id) => (id === box.id ? { reachable: true, freeBytes: null, totalBytes: null } : reachable));
      expect(await run({ kind: 'target', targetId: box.id }, 'schedule')).toBe('ok');
      expect(prune.mock.calls.map(([repo, opts]) => [repo.location, opts])).toEqual([[BOX, { maxRepackMiB: 10_240, maxUnusedPercent: 10 }]]);
    });

    it('marks host_key_changed for each pair of a target whose host key changed', async () => {
      items.update(dokumente.id, { targetIds: [local.id, box.id] });
      check.mockImplementation(async (id) => (id === box.id
        ? { reachable: false, freeBytes: null, totalBytes: null, problem: 'host_key_changed' as const }
        : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.code === 'host_key_changed')).toEqual(['Fotos', 'Dokumente'].map((itemName) => ({
        at: START, itemName, level: 'error', code: 'host_key_changed', data: { targetName: 'Storage Box', targetKind: 'storagebox' }, detail: null,
      })));
      expect(pairs.get(fotos.id, box.id)!.lastResult).toBe('error');
      expect(pairs.get(dokumente.id, box.id)!.lastResult).toBe('error');
      expect(where(backup.mock.calls)).not.toContain(BOX);
      expect(codes(runId)).not.toContain('target_unreachable');
    });

    it('writes signin_expired and backs up nothing at a target whose sign-in expired, the others go on', async () => {
      const store = new TargetStore(db, () => new Date(new Date(START).getTime() + 2000));
      const drive = store.add({
        name: 'OneDrive', kind: 'onedrive', repoId: 'OneDrive'.padEnd(64, '0'), signin: 'ok',
        settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
      });
      items.update(fotos.id, { targetIds: [local.id, drive.id] });
      items.update(dokumente.id, { targetIds: [local.id, drive.id] });
      check.mockImplementation(async (id) => (id === drive.id
        ? { reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' as const }
        : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      // As host_key_changed: each pair of the target gets the step, in the order of the folders.
      expect(steps(runId).filter((s) => s.code === 'signin_expired')).toEqual(['Fotos', 'Dokumente'].map((itemName) => ({
        at: START, itemName, level: 'error', code: 'signin_expired', data: { targetName: 'OneDrive', targetKind: 'onedrive' }, detail: null,
      })));
      expect(pairs.get(fotos.id, drive.id)!.lastResult).toBe('error');
      expect(pairs.get(dokumente.id, drive.id)!.lastResult).toBe('error');
      // Nothing goes into OneDrive, not even an unlock; the local target is backed up for both folders.
      expect(backup.mock.calls.map(([repo]) => repo.location)).not.toContain(drive.location);
      expect(access.mock.calls.map(([where]) => where.id)).not.toContain(drive.id);
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      expect(codes(runId)).not.toContain('target_unreachable');
    });

    /** A Google Drive target, made two seconds after the others. */
    const googleDrive = (name = 'Google Drive'): Target => new TargetStore(db, () => new Date(new Date(START).getTime() + 2000)).add({
      name, kind: 'gdrive', repoId: name.padEnd(64, '0'), signin: 'ok', settings: { path: 'Unraid-Backup' },
    });
    const refusedClient = { reachable: false, freeBytes: null, totalBytes: null, problem: 'client_refused' as const };

    it('writes gdrive_access_refused and backs up nothing at a Google Drive target whose access Google refuses', async () => {
      const drive = googleDrive();
      items.update(fotos.id, { targetIds: [local.id, drive.id] });
      items.update(dokumente.id, { targetIds: [local.id, drive.id] });
      check.mockImplementation(async (id) => (id === drive.id ? refusedClient : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      // As signin_expired: one check of the target, and each of its pairs gets the step, in the order of the folders.
      expect(check.mock.calls.filter(([id]) => id === drive.id)).toEqual([[drive.id, expect.any(AbortSignal), { limit: 'runCheck' }]]);
      expect(steps(runId).filter((s) => s.code === 'gdrive_access_refused')).toEqual(['Fotos', 'Dokumente'].map((itemName) => ({
        at: START, itemName, level: 'error', code: 'gdrive_access_refused', data: { targetName: 'Google Drive', targetKind: 'gdrive' }, detail: null,
      })));
      expect(pairs.get(fotos.id, drive.id)!.lastResult).toBe('error');
      expect(pairs.get(dokumente.id, drive.id)!.lastResult).toBe('error');
      // Nothing goes into Google Drive, not even an unlock; the local target is backed up for both folders.
      expect(access.mock.calls.map(([where]) => where.id)).not.toContain(drive.id);
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      expect(pairs.get(fotos.id, local.id)!.lastResult).toBe('ok');
      expect(codes(runId)).not.toContain('target_unreachable');
      expect(codes(runId)).not.toContain('signin_expired');
    });

    it('goes on with the next target and pair after a refused access at Google, and asks Google once per run', async () => {
      const drive = googleDrive();
      items.update(fotos.id, { targetIds: [drive.id, box.id] });
      check.mockImplementation(async (id) => (id === drive.id ? refusedClient : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      // The Storage Box and the local target are backed up; Google Drive was asked once, not again.
      expect(backedUp()).toEqual([[`item-${fotos.id}`, BOX], [`item-${dokumente.id}`, local.location]]);
      expect(check.mock.calls.filter(([id]) => id === drive.id)).toHaveLength(1);
      expect(steps(runId).filter((s) => s.code === 'gdrive_access_refused').map((s) => s.itemName)).toEqual(['Fotos']);
    });

    it('never writes a step of Google for another kind that answers client_refused', async () => {
      const drive = new TargetStore(db, () => new Date(new Date(START).getTime() + 2000)).add({
        name: 'OneDrive', kind: 'onedrive', repoId: 'OneDrive'.padEnd(64, '0'), signin: 'ok',
        settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
      });
      items.update(fotos.id, { targetIds: [local.id, drive.id] });
      check.mockImplementation(async (id) => (id === drive.id ? refusedClient : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      // As before this delivery: not reachable.
      expect(steps(runId).filter((s) => s.data.targetName === 'OneDrive').map((s) => [s.code, s.data])).toEqual([
        ['target_unreachable', { targetName: 'OneDrive', targetKind: 'onedrive' }],
      ]);
      expect(codes(runId)).not.toContain('gdrive_access_refused');
    });

    /** A USB-Platte, made two seconds after the others. */
    const usbDisk = (): Target => new TargetStore(db, () => new Date(new Date(START).getTime() + 2000)).add({
      name: 'USB-Platte', kind: 'usb', location: path.join(tmp, 'usb-platte'), repoId: 'USB-Platte'.padEnd(64, '0'),
    });
    const usbMissing = { reachable: false, freeBytes: null, totalBytes: null, problem: 'usb_missing' as const };

    it('writes usb_missing as a warning for each pair of a missing USB-Platte, writes no error to them, and the others go on', async () => {
      const disk = usbDisk();
      items.update(fotos.id, { targetIds: [local.id, disk.id] });
      items.update(dokumente.id, { targetIds: [local.id, disk.id] });
      check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('warning');
      // A run by hand: the app catches nothing up for it.
      expect(steps(runId).filter((s) => s.code === 'usb_missing')).toEqual(['Fotos', 'Dokumente'].map((itemName) => ({
        at: START, itemName, level: 'warning', code: 'usb_missing', data: { targetName: 'USB-Platte', targetKind: 'usb', catchUp: 0 }, detail: null,
      })));
      // Yellow, never red: no pair of the disk gets an error.
      expect(pairs.get(fotos.id, disk.id)?.lastResult ?? null).not.toBe('error');
      expect(pairs.get(dokumente.id, disk.id)?.lastResult ?? null).not.toBe('error');
      // Nothing goes to the disk, not even an unlock; the local target is backed up for both folders.
      expect(access.mock.calls.map(([at]) => at.id)).not.toContain(disk.id);
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      expect(codes(runId)).not.toContain('target_unreachable');
    });

    it('says in usb_missing that a run by schedule is caught up', async () => {
      const disk = usbDisk();
      items.update(fotos.id, { targetIds: [disk.id] });
      check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
      await run({ kind: 'target', targetId: disk.id }, 'schedule');
      expect(steps(runId).filter((s) => s.code === 'usb_missing').map((s) => [s.level, s.data])).toEqual([
        ['warning', { targetName: 'USB-Platte', targetKind: 'usb', catchUp: 1 }],
      ]);
    });

    it('never writes usb_missing for another kind that answers it', async () => {
      items.update(fotos.id, { targetIds: [local.id] });
      check.mockImplementation(async () => usbMissing);
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      // As before the foundation: a local folder that is not there is not reachable, red (H2).
      const ofLocal = steps(runId).filter((s) => s.data.targetName === local.name).map((s) => `${s.level} ${s.code}`);
      expect(ofLocal).toContain('error target_unreachable');
      expect(new Set(ofLocal)).toEqual(new Set(['error target_unreachable']));
      expect(codes(runId)).not.toContain('usb_missing');
    });

    describe('missedAt of a USB-Platte', () => {
      const missedAt = (disk: Target): string | null => targets.get(disk.id)!.missedAt;

      it('is set by a run by schedule that finds the disk missing, to the time of that run', async () => {
        const disk = usbDisk();
        items.update(fotos.id, { targetIds: [disk.id] });
        check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
        await run({ kind: 'target', targetId: disk.id }, 'schedule');
        expect(missedAt(disk)).toBe(START);
      });

      it('keeps the first time missed: a later run by schedule changes nothing', async () => {
        const disk = usbDisk();
        targets.setMissedAt(disk.id, '2026-11-27T02:00:00.000Z');
        items.update(fotos.id, { targetIds: [disk.id] });
        check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
        await run({ kind: 'target', targetId: disk.id }, 'schedule');
        expect(missedAt(disk)).toBe('2026-11-27T02:00:00.000Z');
      });

      it('is not set by a run by hand that finds the disk missing', async () => {
        const disk = usbDisk();
        items.update(fotos.id, { targetIds: [disk.id] });
        check.mockImplementation(async (id) => (id === disk.id ? usbMissing : reachable));
        await run({ kind: 'target', targetId: disk.id }, 'manual');
        expect(missedAt(disk)).toBeNull();
      });

      it.each(['manual', 'schedule'] as const)('is emptied by a run (%s) that reaches the disk', async (trigger) => {
        const disk = usbDisk();
        targets.setMissedAt(disk.id, '2026-11-27T02:00:00.000Z');
        items.update(fotos.id, { targetIds: [disk.id] });
        check.mockResolvedValue(reachable);
        await run({ kind: 'target', targetId: disk.id }, trigger);
        expect(missedAt(disk)).toBeNull();
        expect(backedUp()).toEqual([[`item-${fotos.id}`, disk.location]]);
      });

      it('stays when the disk is there but not reachable (red), and when the run is cancelled during the check', async () => {
        const disk = usbDisk();
        targets.setMissedAt(disk.id, '2026-11-27T02:00:00.000Z');
        items.update(fotos.id, { targetIds: [disk.id] });
        check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
        expect(await run({ kind: 'target', targetId: disk.id }, 'schedule')).toBe('error');
        expect(missedAt(disk)).toBe('2026-11-27T02:00:00.000Z');
        check.mockImplementation(async () => {
          controller.abort();
          return reachable;
        });
        await run({ kind: 'target', targetId: disk.id }, 'schedule');
        expect(missedAt(disk)).toBe('2026-11-27T02:00:00.000Z');
      });

      it('never sets anything at another kind that answers usb_missing', async () => {
        items.update(fotos.id, { targetIds: [local.id] });
        check.mockImplementation(async () => usbMissing);
        await run({ kind: 'target', targetId: local.id }, 'schedule');
        expect(targets.get(local.id)!.missedAt).toBeNull();
      });
    });

    /** An S3 target, made two seconds after the others. */
    const s3Store = (): Target => new TargetStore(db, () => new Date(new Date(START).getTime() + 2000)).add({
      name: 'S3', kind: 's3', repoId: 'S3'.padEnd(64, '0'),
      settings: { provider: 'other', endpoint: 's3.example.test', region: 'us-east-1', bucket: 'backup', path: 'unraid-backup', bucketLookup: 'auto' },
    });
    const s3Refused = { reachable: false, freeBytes: null, totalBytes: null, problem: 's3_refused' as const };

    it('writes s3_access_refused as an error and backs up nothing at an S3 target whose provider refuses the key', async () => {
      const bucket = s3Store();
      items.update(fotos.id, { targetIds: [local.id, bucket.id] });
      check.mockImplementation(async (id) => (id === bucket.id ? s3Refused : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.code === 's3_access_refused')).toEqual([{
        at: START, itemName: 'Fotos', level: 'error', code: 's3_access_refused', data: { targetName: 'S3', targetKind: 's3' }, detail: null,
      }]);
      expect(pairs.get(fotos.id, bucket.id)!.lastResult).toBe('error');
      expect(access.mock.calls.map(([at]) => at.id)).not.toContain(bucket.id);
      expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location]]);
      expect(codes(runId)).not.toContain('target_unreachable');
    });

    it('never writes s3_access_refused for another kind that answers s3_refused', async () => {
      items.update(fotos.id, { targetIds: [box.id] });
      check.mockImplementation(async (id) => (id === box.id ? s3Refused : reachable));
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.data.targetName === 'Storage Box').map((s) => [s.code, s.data])).toEqual([
        ['target_unreachable', { targetName: 'Storage Box', targetKind: 'storagebox' }],
      ]);
      expect(codes(runId)).not.toContain('s3_access_refused');
    });

    it('tells Google\'s daily limit as upload_limit', async () => {
      const drive = googleDrive();
      items.update(fotos.id, { targetIds: [local.id, drive.id] });
      // Uploaded before: not a first upload, which would wait for the end of the run.
      pairs.ensure(fotos.id, drive.id);
      pairs.update(fotos.id, drive.id, { firstComplete: true, lastResult: 'ok' });
      backup.mockImplementation(async (repo, request) => {
        calls.push({ repo, request });
        if (repo.location === drive.location) throw new ResticError('backup', 'upload_limit', 1, 'Received upload limit error');
        return outcome();
      });
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.code === 'backup_failed')).toEqual([{
        at: START, itemName: 'Fotos', level: 'error', code: 'backup_failed', data: { reason: 'upload_limit', targetName: 'Google Drive' },
        detail: null,
      }]);
      expect(pairs.get(fotos.id, drive.id)!.lastResult).toBe('error');
      // The others go on.
      expect(backedUp()).toEqual([
        [`item-${fotos.id}`, local.location], [`item-${fotos.id}`, drive.location], [`item-${dokumente.id}`, local.location],
      ]);
    });

    it('never tells Google\'s daily limit for another kind', async () => {
      backup.mockImplementation(async (repo, request) => {
        calls.push({ repo, request });
        if (repo.location === BOX) throw new ResticError('backup', 'upload_limit', 1, '');
        return outcome();
      });
      expect(await run({ kind: 'all' }, 'manual')).toBe('error');
      expect(steps(runId).filter((s) => s.code === 'backup_failed').map((s) => s.data)).toEqual([
        { reason: 'other', targetName: 'Storage Box' },
      ]);
    });

    it('steps of a pair name their target and its upload limit', async () => {
      targets.setUploadLimit(box.id, 20);
      expect(await run({ kind: 'item', itemId: fotos.id }, 'manual')).toBe('ok');
      const done = steps(runId).filter((s) => s.code === 'backup_done');
      expect(done.map((s) => s.data)).toEqual([
        { newBytes: 1024, files: 12, durationSeconds: 3, targetName: 'Lokale Platte' },
        { newBytes: 1024, files: 12, durationSeconds: 3, targetName: 'Storage Box', uploadLimitMbit: 20 },
      ]);
      expect(steps(runId).filter((s) => s.itemName === 'Fotos').every((s) => typeof s.data.targetName === 'string')).toBe(true);
      expect(runEvents().map((e) => e.run)).toContainEqual({
        id: runId, itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0, targetName: 'Storage Box', uploadLimitMbit: 20,
        targetId: box.id, area: 'folders',
      });
    });

    it('gives a backup the upload limit and the silence of its target from one reading right before it', async () => {
      const silenceMs = vi.fn(LIMITS.silenceMs);
      // The limit changes while the first pair is backed up, after the run began.
      backup.mockImplementationOnce(changing(() => targets.setUploadLimit(box.id, 20)));
      expect(await run({ kind: 'item', itemId: fotos.id }, 'manual', { limits: testLimits({ silenceMs }) })).toBe('ok');
      const [repo, , , , silence] = backup.mock.calls[1]!;
      expect(repo).toMatchObject({ location: BOX, limitUploadKib: uploadLimitKib(20) });
      expect(silence).toBe(LIMITS.silenceMs({ kind: 'storagebox', uploadLimitMbit: 20 }));
      expect(silenceMs.mock.calls.at(-1)![0]).toMatchObject({ id: box.id, uploadLimitMbit: 20 });
    });

    it('puts unfinished first uploads at the end of the whole run', async () => {
      pairs.update(fotos.id, box.id, { firstComplete: false });
      expect(await run({ kind: 'all' }, 'manual')).toBe('ok');
      expect(backedUp()).toEqual([
        [`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location], [`item-${fotos.id}`, BOX],
      ]);
    });

    // A changed upload limit ends the backup under way (the queue aborts the signal `working` gave, with ABORT_BY_LIMIT);
    // the run backs the same pair up once more with the new value.
    describe('when the upload limit changes during a backup', () => {
      let limit: AbortController | null;
      let working: Mock<NonNullable<RunnerDeps['working']>>;
      let silenceMs: Mock<Limits['silenceMs']>;
      /** How many backups to the box still wait for the end of their signal and end as restic does after an abort. */
      let held: number;
      const toBox = (): Parameters<Backup>[] => backup.mock.calls.filter(([repo]) => repo.location === BOX);

      beforeEach(() => {
        limit = null;
        held = 0;
        working = vi.fn((_id, now) => {
          limit = now === null ? null : new AbortController();
          return limit?.signal ?? null;
        });
        silenceMs = vi.fn(LIMITS.silenceMs);
        backup.mockImplementation(async (repo, request, _onProgress, signal) => {
          calls.push({ repo, request });
          if (repo.location === BOX && held > 0) {
            held -= 1;
            await new Promise<void>((resolve) => {
              if (signal?.aborted === true) resolve();
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            throw cancelledError();
          }
          return outcome();
        });
      });

      function start(patch: Partial<RunnerDeps> = {}): ReturnType<typeof run> {
        return run({ kind: 'item', itemId: fotos.id }, 'manual', { working, limits: testLimits({ silenceMs }), ...patch });
      }

      /** The folder Fotos; `change` happens once the backup to the box waits, then the limit signal strikes. */
      async function runWithChange(change: () => void, patch: Partial<RunnerDeps> = {}): ReturnType<typeof run> {
        held = 1;
        const done = start(patch);
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        change();
        limit!.abort(ABORT_BY_LIMIT);
        return done;
      }

      it('restarts the same pair with the new limit and its silence, and keeps the run\u2019s result', async () => {
        targets.setUploadLimit(box.id, 20);
        expect(await runWithChange(() => targets.setUploadLimit(box.id, 40))).toBe('ok');
        expect(toBox()).toHaveLength(2);
        expect(toBox()[0]![0]).toMatchObject({ limitUploadKib: uploadLimitKib(20) });
        expect(toBox()[1]![0]).toMatchObject({ limitUploadKib: 4882 });
        expect(toBox()[1]![4]).toBe(LIMITS.silenceMs({ kind: 'storagebox', uploadLimitMbit: 40 }));
        expect(silenceMs.mock.calls.at(-1)![0]).toMatchObject({ id: box.id, uploadLimitMbit: 40 });
        // The same folder both times; the pair before it stays as it was stored.
        expect(toBox()[1]![1]).toEqual(toBox()[0]![1]);
        expect(steps(runId).filter((s) => s.code === 'limit_changed')).toEqual([expect.objectContaining({
          level: 'info', itemName: 'Fotos', data: { targetName: 'Storage Box', fromMbit: 20, toMbit: 40 },
        })]);
        expect(codes(runId).filter((c) => c === 'backup_done')).toHaveLength(2);
        expect(codes(runId)).not.toContain('backup_failed');
        expect(codes(runId)).not.toContain('cancelled');
        expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok' });
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
        expect(runs.get(runId)).toMatchObject({ result: 'ok', itemCount: 2 });
      });

      it('restarts without a limit when it is cleared', async () => {
        targets.setUploadLimit(box.id, 20);
        expect(await runWithChange(() => targets.setUploadLimit(box.id, null))).toBe('ok');
        expect(toBox()[1]![0]).not.toHaveProperty('limitUploadKib');
        expect(toBox()[1]![4]).toBe(LIMITS.silenceMs({ kind: 'storagebox', uploadLimitMbit: null }));
        expect(steps(runId).find((s) => s.code === 'limit_changed')!.data).toEqual({ targetName: 'Storage Box', fromMbit: 20, toMbit: null });
      });

      it('records a limit set where there was none', async () => {
        expect(await runWithChange(() => targets.setUploadLimit(box.id, 40))).toBe('ok');
        expect(toBox()[0]![0]).not.toHaveProperty('limitUploadKib');
        expect(toBox()[1]![0]).toMatchObject({ limitUploadKib: 4882 });
        expect(steps(runId).find((s) => s.code === 'limit_changed')!.data).toEqual({ targetName: 'Storage Box', fromMbit: null, toMbit: 40 });
      });

      it('announces restarting while the new backup starts', async () => {
        targets.setUploadLimit(box.id, 20);
        await runWithChange(() => targets.setUploadLimit(box.id, 40));
        const announced = runEvents().map((e) => e.run).filter((r) => r !== null);
        expect(announced.filter((r) => r.restarting === true)).toEqual([{
          id: runId, itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0, targetName: 'Storage Box',
          uploadLimitMbit: 40, restarting: true, targetId: box.id, area: 'folders',
        }]);
      });

      it('reports each backup to `working`, and nothing of the clean-up', async () => {
        due(box);
        expect(await runWithChange(() => targets.setUploadLimit(box.id, 40))).toBe('ok');
        // A folder is told with what it leaves out, so that the queue can end its backup when that changes.
        const folder = { id: fotos.id, excluded: [] };
        expect(working.mock.calls.map(([, now]) => now)).toEqual([
          { targetId: local.id, limitKib: null, folder }, null,
          { targetId: box.id, limitKib: null, folder }, null,
          { targetId: box.id, limitKib: 4882, folder }, null,
        ]);
        expect(working.mock.calls.every(([id]) => id === runId)).toBe(true);
        // Nothing is reported once the clean-up begins.
        if (prune.mock.calls.length > 0) {
          expect(working.mock.invocationCallOrder.at(-1)!).toBeLessThan(prune.mock.invocationCallOrder[0]!);
        }
      });

      it('lets a cancel in the time between win: no restart, the pair before it stays', async () => {
        expect(await runWithChange(() => controller.abort())).toBe('cancelled');
        expect(toBox()).toHaveLength(1);
        expect(codes(runId)).not.toContain('limit_changed');
        expect(codes(runId)).toContain('cancelled');
        expect(codes(runId)).not.toContain('backup_failed');
        expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok' });
        expect(runs.get(runId)).toMatchObject({ result: 'cancelled' });
      });

      it('lets a stop of the app win: interrupted, no restart', async () => {
        const result = await runWithChange(() => {
          controller.abort(ABORT_BY_STOP);
          stopController.abort(ABORT_BY_STOP);
        });
        expect(result).toBe('interrupted');
        expect(toBox()).toHaveLength(1);
        expect(codes(runId)).not.toContain('limit_changed');
      });

      it('ends as cancelled when the cancel comes during the restarted backup', async () => {
        held = 2;
        const done = start();
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        targets.setUploadLimit(box.id, 40);
        limit!.abort(ABORT_BY_LIMIT);
        await vi.waitFor(() => expect(toBox()).toHaveLength(2));
        controller.abort();
        expect(await done).toBe('cancelled');
        expect(codes(runId)).toContain('limit_changed');
        expect(codes(runId)).toContain('cancelled');
        // The step names the limit the restarted backup ran with.
        expect(steps(runId).find((s) => s.code === 'cancelled')!.data).toEqual({ targetName: 'Storage Box', uploadLimitMbit: 40 });
        expect(codes(runId)).not.toContain('backup_failed');
        expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok' });
      });

      it('fails the restarted pair as stalled when its silence strikes, not as cancelled', async () => {
        held = 1;
        const done = start();
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        backup.mockImplementationOnce(async () => {
          throw new ResticError('backup', 'stalled', null, '', 900_000);
        });
        targets.setUploadLimit(box.id, 40);
        limit!.abort(ABORT_BY_LIMIT);
        expect(await done).toBe('error');
        expect(steps(runId).find((s) => s.code === 'backup_failed')!.data).toMatchObject({ reason: 'stalled', limitSeconds: 900, uploadLimitMbit: 40 });
        expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok' });
      });

      it('takes a limit changed during the check of the folder for the backup after it', async () => {
        targets.setUploadLimit(box.id, 20);
        // The check of the folder waits for its disk; meanwhile the owner changes the limit, and its quiet time ends.
        const real = fsp.stat as (...args: unknown[]) => Promise<unknown>;
        const gate = Promise.withResolvers<void>();
        let checking = false;
        vi.spyOn(fsp, 'stat').mockImplementation((async (...args: unknown[]) => {
          if (args[0] === fotos.ref) {
            checking = true;
            await gate.promise;
          }
          return real.apply(fsp, args);
        }) as never);
        const done = run({ kind: 'target', targetId: box.id }, 'schedule', { working, limits: testLimits({ silenceMs }) });
        await vi.waitFor(() => expect(checking).toBe(true));
        expect(working).not.toHaveBeenCalled();
        targets.setUploadLimit(box.id, 40);
        gate.resolve();
        expect(await done).toBe('ok');
        expect(toBox()).toHaveLength(1);
        expect(toBox()[0]![0]).toMatchObject({ limitUploadKib: 4882 });
        expect(toBox()[0]![4]).toBe(LIMITS.silenceMs({ kind: 'storagebox', uploadLimitMbit: 40 }));
        expect(working.mock.calls[0]![1]).toEqual({ targetId: box.id, limitKib: 4882, folder: { id: fotos.id, excluded: [] } });
        expect(steps(runId).find((s) => s.code === 'backup_done')!.data).toMatchObject({ uploadLimitMbit: 40 });
      });

      it('makes no row for a target removed during the check of the folder', async () => {
        const real = fsp.stat as (...args: unknown[]) => Promise<unknown>;
        const gate = Promise.withResolvers<void>();
        let checking = false;
        vi.spyOn(fsp, 'stat').mockImplementation((async (...args: unknown[]) => {
          if (args[0] === fotos.ref) {
            checking = true;
            await gate.promise;
          }
          return real.apply(fsp, args);
        }) as never);
        const done = run({ kind: 'target', targetId: box.id }, 'schedule', { working });
        await vi.waitFor(() => expect(checking).toBe(true));
        targets.remove(box.id);
        gate.resolve();
        await done;
        expect(pairs.get(fotos.id, box.id)).toBeNull();
        expect(pairs.ofTarget(box.id)).toEqual([]);
        // Only the start was told before the check; nothing for the pair after it.
        expect(steps(runId).filter((s) => s.itemName === fotos.name).map((s) => s.code)).toEqual(['backup_started']);
        expect(toBox()).toHaveLength(0);
        expect(working).not.toHaveBeenCalled();
      });

      it('restarts without a step limit_changed when the limit is back at its old value', async () => {
        targets.setUploadLimit(box.id, 20);
        expect(await runWithChange(() => {
          targets.setUploadLimit(box.id, 40);
          targets.setUploadLimit(box.id, 20);
        })).toBe('ok');
        expect(toBox()).toHaveLength(2);
        expect(toBox()[1]![0]).toMatchObject({ limitUploadKib: uploadLimitKib(20) });
        expect(codes(runId)).not.toContain('limit_changed');
      });

      it('restarts with the newest value when the limit changes again while restic ends', async () => {
        targets.setUploadLimit(box.id, 20);
        backup.mockImplementationOnce(async (repo, request) => {
          calls.push({ repo, request });
          return outcome();
        });
        backup.mockImplementationOnce(async (repo, request, _onProgress, signal) => {
          calls.push({ repo, request });
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
          // restic takes a moment to end; the owner saves once more.
          targets.setUploadLimit(box.id, 50);
          throw cancelledError();
        });
        const done = start();
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        targets.setUploadLimit(box.id, 40);
        limit!.abort(ABORT_BY_LIMIT);
        expect(await done).toBe('ok');
        expect(toBox()).toHaveLength(2);
        expect(toBox()[1]![0]).toMatchObject({ limitUploadKib: uploadLimitKib(50) });
        expect(steps(runId).filter((s) => s.code === 'limit_changed').map((s) => s.data)).toEqual([
          { targetName: 'Storage Box', fromMbit: 20, toMbit: 50 },
        ]);
      });

      it('does not restart a backup that ends in another way, whatever the signal says', async () => {
        backup.mockImplementation(async (repo) => {
          if (repo.location === BOX) {
            limit!.abort(ABORT_BY_LIMIT);
            throw new ResticError('backup', 'locked', 1, 'locked');
          }
          return outcome();
        });
        expect(await start()).toBe('error');
        expect(toBox()).toHaveLength(1);
        expect(codes(runId)).not.toContain('limit_changed');
      });

      it('works without `working` as before', async () => {
        expect(await run({ kind: 'item', itemId: fotos.id }, 'manual')).toBe('ok');
        expect(backup).toHaveBeenCalledTimes(2);
      });
    });

    // Beta, 20.12.2026: the subfolders a folder backs up change while it is backed up (a tester picked 1 of 24 and the
    // upload went on with all of them). The queue aborts the signal `working` gave with ABORT_BY_CHOICE; the run backs
    // the same pair up once more with the folder as it is stored now.
    describe('when the subfolders of the folder change during its backup', () => {
      let choice: AbortController | null;
      let working: Mock<NonNullable<RunnerDeps['working']>>;
      let held: number;
      const toBox = (): Parameters<Backup>[] => backup.mock.calls.filter(([repo]) => repo.location === BOX);

      beforeEach(() => {
        choice = null;
        held = 0;
        working = vi.fn((_id, now) => {
          choice = now === null ? null : new AbortController();
          return choice?.signal ?? null;
        });
        backup.mockImplementation(async (repo, request, _onProgress, signal) => {
          calls.push({ repo, request });
          if (repo.location === BOX && held > 0) {
            held -= 1;
            await new Promise<void>((resolve) => {
              if (signal?.aborted === true) resolve();
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            throw cancelledError();
          }
          return outcome();
        });
      });

      /** The folder Fotos; `change` happens once the backup to the box waits, then the signal strikes. */
      async function runWithChange(change: () => void): ReturnType<typeof run> {
        held = 1;
        const done = run({ kind: 'item', itemId: fotos.id }, 'manual', { working });
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        change();
        choice!.abort(ABORT_BY_CHOICE);
        return done;
      }

      it('tells `working` which folder it backs up and what it leaves out', async () => {
        items.update(fotos.id, { excluded: ['Alt'] });
        expect(await run({ kind: 'item', itemId: fotos.id }, 'manual', { working })).toBe('ok');
        expect(working.mock.calls.map(([, now]) => now).filter((now) => now !== null)).toEqual([
          expect.objectContaining({ targetId: local.id, folder: { id: fotos.id, excluded: ['Alt'] } }),
          expect.objectContaining({ targetId: box.id, folder: { id: fotos.id, excluded: ['Alt'] } }),
        ]);
      });

      it('restarts the same pair with the subfolders left out now, says so once, and keeps the run\u2019s result', async () => {
        expect(await runWithChange(() => items.update(fotos.id, { excluded: ['Alt', 'Roh'] }))).toBe('ok');
        expect(toBox()).toHaveLength(2);
        expect(toBox()[0]![1].excludes).toEqual([...GENERAL_EXCLUDES]);
        expect(toBox()[1]![1].excludes).toEqual([
          escapeExclude(path.join(fotos.ref, 'Alt')), escapeExclude(path.join(fotos.ref, 'Roh')), ...GENERAL_EXCLUDES,
        ]);
        // The second attempt is told with what it works: a further change is measured against it.
        expect(working.mock.calls.map(([, now]) => now).filter((now) => now !== null).at(-1)).toMatchObject({
          targetId: box.id, folder: { id: fotos.id, excluded: ['Alt', 'Roh'] },
        });
        expect(steps(runId).filter((s) => s.code === 'choice_changed')).toEqual([expect.objectContaining({
          level: 'info', itemName: 'Fotos', data: { targetName: 'Storage Box' },
        })]);
        expect(codes(runId).filter((c) => c === 'backup_done')).toHaveLength(2);
        expect(codes(runId)).not.toContain('backup_failed');
        expect(codes(runId)).not.toContain('cancelled');
        expect(codes(runId)).not.toContain('limit_changed');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true });
        expect(runs.get(runId)).toMatchObject({ result: 'ok', itemCount: 2 });
      });

      it('passes the folder over without a failure when it was switched off meanwhile', async () => {
        expect(await runWithChange(() => items.update(fotos.id, { enabled: false, excluded: ['Alt'] }))).toBe('ok');
        expect(toBox()).toHaveLength(1);
        expect(codes(runId)).not.toContain('backup_failed');
        expect(codes(runId)).not.toContain('choice_changed');
      });

      it('a cancel of the run while the signal strikes is a cancel, not a restart', async () => {
        held = 1;
        const done = run({ kind: 'item', itemId: fotos.id }, 'manual', { working });
        await vi.waitFor(() => expect(toBox()).toHaveLength(1));
        items.update(fotos.id, { excluded: ['Alt'] });
        controller.abort();
        choice!.abort(ABORT_BY_CHOICE);
        expect(await done).toBe('cancelled');
        expect(toBox()).toHaveLength(1);
        expect(codes(runId)).not.toContain('choice_changed');
      });
    });

    // The first upload of Fotos to the box (S1 to S10): the queue is imitated by `uploading`, whose signal it aborts
    // with ABORT_BY_YIELD to make room, and by `tried`.
    describe('a first upload over the internet', () => {
      const GB = 1_000_000_000;
      let yieldController: AbortController | null;
      let uploading: Mock<NonNullable<RunnerDeps['uploading']>>;
      let tried: Mock<NonNullable<RunnerDeps['tried']>>;
      type Status = (bytesDone: number, totalBytes?: number) => void;

      /** Each backup to the box runs `script` with a way to report a status line; the others end well. */
      function toBox(script: (status: Status, signal: AbortSignal) => Promise<BackupOutcome>): void {
        backup.mockImplementation(async (repo, request, onProgress, signal) => {
          calls.push({ repo, request });
          if (repo.location !== BOX) return outcome();
          const status: Status = (bytesDone, totalBytes = 1000) => onProgress?.({ percent: null, filesDone: 0, bytesDone, totalBytes });
          return script(status, signal!);
        });
      }

      /** Ends as restic does once its signal aborts. */
      async function endedBy(signal: AbortSignal): Promise<never> {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw cancelledError();
      }

      const makeRoom = (): void => yieldController!.abort(ABORT_BY_YIELD);
      const upload = () => pairs.get(fotos.id, box.id)?.upload ?? null;
      const begin = (patch: { doneBytes: number; totalBytes?: number; rateBytesPerSecond?: number }): void => {
        pairs.ensure(fotos.id, box.id);
        pairs.update(fotos.id, box.id, { firstComplete: false });
        pairs.setUpload(fotos.id, box.id, patch);
      };
      const start = (scope: RunScope = { kind: 'item', itemId: fotos.id }, trigger: RunTrigger = 'manual', patch: Partial<RunnerDeps> = {}) =>
        run(scope, trigger, { uploading, tried, ...patch });

      beforeEach(() => {
        // Fotos never tried the box.
        pairs.remove(fotos.id, box.id);
        yieldController = null;
        uploading = vi.fn((_id, on) => {
          yieldController = on ? new AbortController() : null;
          return yieldController?.signal ?? null;
        });
        tried = vi.fn();
      });

      // Beta, 20.12.2026: a tester picked 1 of 24 subfolders after a first attempt, and the row went on saying
      // „132 MB von 8 GB“: what an attempt counted belongs to the subfolders it was made with.
      describe('and the subfolders of the folder change', () => {
        let choice: AbortController | null;
        const working: NonNullable<RunnerDeps['working']> = (_id, now) => {
          choice = now === null ? null : new AbortController();
          return choice?.signal ?? null;
        };

        it('the upload begins anew with the subfolders left out now and counts from 0', async () => {
          begin({ doneBytes: 5 * GB, totalBytes: 8 * GB });
          const seen: unknown[] = [];
          toBox(async (status, signal) => {
            seen.push(upload());
            if (seen.length === 1) {
              status(6 * GB, 8 * GB);
              items.update(fotos.id, { excluded: ['Alt'] });
              choice!.abort(ABORT_BY_CHOICE);
              return endedBy(signal);
            }
            status(1 * GB, 1 * GB);
            return outcome();
          });
          expect(await start(undefined, undefined, { working })).toBe('ok');
          expect(seen).toHaveLength(2);
          expect(seen[0]).toMatchObject({ doneBytes: 5 * GB, totalBytes: 8 * GB });
          expect(seen[1]).toMatchObject({ doneBytes: 0, totalBytes: null });
          const boxCalls = calls.filter((call) => call.repo.location === BOX);
          expect(boxCalls[1]!.request.excludes).toEqual([escapeExclude(path.join(fotos.ref, 'Alt')), ...GENERAL_EXCLUDES]);
          expect(steps(runId).filter((s) => s.code === 'choice_changed')).toEqual([expect.objectContaining({
            level: 'info', itemName: 'Fotos', data: { targetName: 'Storage Box' },
          })]);
          expect(codes(runId)).not.toContain('upload_paused');
          expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: true, lastResult: 'ok' });
        });

        it('an upload that makes room after the change keeps nothing of what the old choice counted', async () => {
          toBox(async (status, signal) => {
            status(132, 8000);
            items.update(fotos.id, { excluded: ['Alt'] });
            makeRoom();
            return endedBy(signal);
          });
          expect(await start()).toBe('ok');
          expect(upload()).toMatchObject({ doneBytes: 0, totalBytes: null });
          expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false });
        });

        it('an upload that fails after the change keeps nothing of the old count either', async () => {
          toBox(async (status) => {
            status(132, 8000);
            items.update(fotos.id, { excluded: ['Alt'] });
            throw new ResticError('backup', 'other', null, '');
          });
          expect(await start()).toBe('error');
          expect(upload()).toMatchObject({ doneBytes: 0, totalBytes: null });
        });

        it('without a change an upload that makes room keeps its count', async () => {
          toBox(async (status, signal) => {
            status(132, 8000);
            makeRoom();
            return endedBy(signal);
          });
          expect(await start()).toBe('ok');
          expect(upload()).toMatchObject({ doneBytes: 132, totalBytes: 8000 });
        });
      });

      it('marks a pair as begun before its first upload', async () => {
        let seen: unknown = 'not called';
        toBox(async () => {
          seen = upload();
          return outcome();
        });
        expect(await start()).toBe('ok');
        expect(seen).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: START });
        // Only around the backup to the box, right before it and after it.
        expect(uploading.mock.calls).toEqual([[runId, true], [runId, false]]);
        expect(uploading.mock.invocationCallOrder[0]!).toBeLessThan(backup.mock.invocationCallOrder[1]!);
        expect(uploading.mock.invocationCallOrder[1]!).toBeGreaterThan(backup.mock.invocationCallOrder[1]!);
        expect(tried).toHaveBeenCalledExactlyOnceWith(runId, { itemId: fotos.id, targetId: box.id });
      });

      it('writes progress at most once a minute and at once when it makes room', async () => {
        const seen: number[] = [];
        toBox(async (status, signal) => {
          status(100);
          advance(30_000);
          status(200);
          seen.push(upload()!.doneBytes);
          advance(30_000);
          status(300);
          seen.push(upload()!.doneBytes);
          advance(30_000);
          status(400);
          seen.push(upload()!.doneBytes);
          makeRoom();
          return endedBy(signal);
        });
        expect(await start()).toBe('ok');
        expect(seen).toEqual([0, 300, 300]);
        expect(upload()).toMatchObject({ doneBytes: 400, totalBytes: 1000 });
        expect(steps(runId).filter((s) => s.code === 'upload_paused')).toEqual([expect.objectContaining({
          itemName: 'Fotos', level: 'info', data: { targetName: 'Storage Box', reason: 'yield', doneBytes: 400, totalBytes: 1000 },
        })]);
        // The run made room: no thinning, no clean-up (the local disk was due), no measuring, no count.
        for (const call of [forget, prune, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
        expect(codes(runId)).not.toContain('cancelled');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false, lastResult: null });
        expect(pairs.get(fotos.id, local.id)).toMatchObject({ lastResult: 'ok' });
      });

      it('measures the rate only after ten minutes of growth', async () => {
        const rates: (number | null)[] = [];
        toBox(async (status) => {
          status(1, 10 * GB);
          advance(540_000);
          status(540_000_001, 10 * GB);
          rates.push(upload()!.rateBytesPerSecond);
          advance(60_000);
          status(600_000_001, 10 * GB);
          rates.push(upload()!.rateBytesPerSecond);
          advance(60_000);
          status(660_000_001, 10 * GB);
          return outcome();
        });
        expect(await start()).toBe('ok');
        expect(rates).toEqual([null, 1_000_000]);
        expect(upload()).toMatchObject({ doneBytes: 660_000_001, totalBytes: 10 * GB, rateBytesPerSecond: 1_000_000 });
      });

      it('keeps the progress of a first upload after a restart for the limit', async () => {
        targets.setUploadLimit(box.id, 20);
        let limit: AbortController | null = null;
        const working = vi.fn<NonNullable<RunnerDeps['working']>>((_id, now) => {
          limit = now === null ? null : new AbortController();
          return limit?.signal ?? null;
        });
        let attempts = 0;
        toBox(async (status, signal) => {
          attempts += 1;
          if (attempts === 1) {
            status(5000, 10 * GB);
            targets.setUploadLimit(box.id, 40);
            limit!.abort(ABORT_BY_LIMIT);
            return endedBy(signal);
          }
          advance(60_000);
          status(9000, 10 * GB);
          return outcome();
        });
        expect(await start(undefined, undefined, { working })).toBe('ok');
        expect(attempts).toBe(2);
        // The status line of the restarted attempt is stored, a minute after it began.
        expect(upload()).toMatchObject({ doneBytes: 9000, progressAt: new Date(t.getTime()).toISOString() });
        const announced = runEvents().map((e) => e.run).filter((r) => r?.targetName === 'Storage Box');
        expect(announced.filter((r) => r!.restarting === true)).toEqual([expect.objectContaining({ firstUpload: true, uploadLimitMbit: 40 })]);
        // 10 GB − 9000 bytes at 40 Mbit/s (5 MB/s), rounded up.
        expect(announced.at(-1)).toMatchObject({
          firstUpload: true, rereading: false, doneBytes: 9000, totalBytes: 10 * GB, uploadLimitMbit: 40, remainingSeconds: 2000,
        });
      });

      it('clears the rate after a restart for the limit', async () => {
        begin({ doneBytes: 1000, totalBytes: 10 * GB, rateBytesPerSecond: 2_500_000 });
        let limit: AbortController | null = null;
        const working = vi.fn<NonNullable<RunnerDeps['working']>>((_id, now) => {
          limit = now === null ? null : new AbortController();
          return limit?.signal ?? null;
        });
        let attempts = 0;
        let rateAtRestart: number | null | undefined;
        toBox(async (status, signal) => {
          attempts += 1;
          if (attempts === 1) {
            advance(60_000);
            status(5000, 10 * GB);
            targets.setUploadLimit(box.id, 40);
            limit!.abort(ABORT_BY_LIMIT);
            return endedBy(signal);
          }
          rateAtRestart = upload()!.rateBytesPerSecond;
          return outcome();
        });
        expect(await start(undefined, undefined, { working })).toBe('ok');
        expect(attempts).toBe(2);
        expect(rateAtRestart).toBeNull();
        // The restarted attempt was shorter than ten minutes: no rate yet, the limit counts.
        expect(upload()).toMatchObject({ doneBytes: 5000, rateBytesPerSecond: null });
        expect(codes(runId)).toContain('limit_changed');
        expect(codes(runId)).not.toContain('upload_paused');
      });

      it('says rereading while bytes_done is below the old mark', async () => {
        targets.setUploadLimit(box.id, 20);
        begin({ doneBytes: 50 * GB, totalBytes: 100 * GB });
        toBox(async (status) => {
          advance(1000);
          status(20 * GB, 100 * GB);
          advance(1000);
          status(60 * GB, 100 * GB);
          return outcome();
        });
        expect(await start()).toBe('ok');
        const base = {
          id: runId, itemName: 'Fotos', itemIndex: 2, itemCount: 2, percent: null, waiting: 0, targetName: 'Storage Box', uploadLimitMbit: 20,
          targetId: box.id, area: 'folders',
        };
        expect(runEvents().map((e) => e.run).filter((r) => r?.targetName === 'Storage Box')).toEqual([
          { ...base, firstUpload: true },
          // 50 GB left at 20 Mbit/s (2.5 MB/s): 20 000 s.
          { ...base, firstUpload: true, rereading: true, doneBytes: 20 * GB, totalBytes: 100 * GB, rereadOf: 50 * GB, remainingSeconds: 20_000 },
          { ...base, firstUpload: true, rereading: false, doneBytes: 60 * GB, totalBytes: 100 * GB, remainingSeconds: 16_000 },
        ]);
      });

      // The owner's remark of 21.12.2026: what is read is not what is sent. A first upload asks restic to count what
      // really goes to the target, and the run says it beside the bytes read.
      it('asks restic to count what really goes to the box and says it beside the bytes read; the backup into the house is not asked', async () => {
        backup.mockImplementation(async (repo, request, onProgress) => {
          calls.push({ repo, request });
          if (repo.location !== BOX) return outcome();
          // A status is announced at most once a second.
          advance(1000);
          onProgress?.({ percent: null, filesDone: 0, bytesDone: 20 * GB, totalBytes: 100 * GB, addedBytes: 3 * GB });
          return outcome();
        });
        expect(await start()).toBe('ok');
        const asked = calls.map((call) => [call.repo.location === BOX, call.request.countAdded === true]);
        expect(asked).toContainEqual([true, true]);
        expect(asked).toContainEqual([false, false]);
        expect(asked).not.toContainEqual([false, true]);
        expect(runEvents().map((e) => e.run).filter((r) => r?.targetName === 'Storage Box' && r.doneBytes !== undefined)).toEqual([
          expect.objectContaining({ firstUpload: true, doneBytes: 20 * GB, totalBytes: 100 * GB, addedBytes: 3 * GB }),
        ]);
      });

      it('begins no further unfinished pair after making room', async () => {
        items.update(dokumente.id, { targetIds: [local.id, box.id] });
        toBox(async (_status, signal) => {
          makeRoom();
          return endedBy(signal);
        });
        expect(await start({ kind: 'all' }, 'schedule')).toBe('ok');
        expect(backedUp()).toEqual([
          [`item-${fotos.id}`, local.location], [`item-${dokumente.id}`, local.location], [`item-${fotos.id}`, BOX],
        ]);
        expect(pairs.get(dokumente.id, box.id)).toBeNull();
        expect(tried.mock.calls).toEqual([[runId, { itemId: fotos.id, targetId: box.id }]]);
        expect(codes(runId).filter((c) => c === 'upload_paused')).toHaveLength(1);
        for (const call of [forget, prune, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
      });

      it('makes room before restic starts when the queue asks for it at once', async () => {
        uploading.mockImplementation((_id, on) => {
          yieldController = on ? new AbortController() : null;
          yieldController?.abort(ABORT_BY_YIELD);
          return yieldController?.signal ?? null;
        });
        expect(await start()).toBe('ok');
        expect(backedUp()).toEqual([[`item-${fotos.id}`, local.location]]);
        expect(upload()).toEqual({ doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: START });
        expect(steps(runId).find((s) => s.code === 'upload_paused')!.data).toEqual({
          targetName: 'Storage Box', reason: 'yield', doneBytes: 0, totalBytes: null,
        });
        expect(uploading.mock.calls.map(([, on]) => on)).toEqual([true, false]);
      });

      it('ends at once without thinning when the room was asked for as the upload ended', async () => {
        toBox(async () => {
          makeRoom();
          return outcome();
        });
        expect(await start()).toBe('ok');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: true, lastResult: 'ok' });
        expect(codes(runId)).not.toContain('upload_paused');
        for (const call of [forget, prune, usedBytes, snapshots]) expect(call).not.toHaveBeenCalled();
      });

      it('finishes the pair and marks firstComplete when the upload ends', async () => {
        toBox(async (status) => {
          status(700, 900);
          return outcome();
        });
        expect(await start()).toBe('ok');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({
          firstComplete: true, lastResult: 'ok', upload: { doneBytes: 700, totalBytes: 900, rateBytesPerSecond: null, progressAt: START },
        });
        expect(codes(runId)).not.toContain('upload_paused');
        // Once complete, the pair is no first upload any more: the next run does not tell the queue.
        uploading.mockClear();
        expect(await start()).toBe('ok');
        expect(uploading).not.toHaveBeenCalled();
      });

      it('pauses with reason cancelled on a cancel, and the run is cancelled', async () => {
        toBox(async (status, signal) => {
          status(300);
          controller.abort();
          return endedBy(signal);
        });
        expect(await start()).toBe('cancelled');
        expect(upload()).toMatchObject({ doneBytes: 300 });
        expect(steps(runId).filter((s) => s.itemName === 'Fotos' && s.data.targetName === 'Storage Box').map((s) => [s.code, s.level, s.data])).toEqual([
          ['backup_started', 'info', { targetName: 'Storage Box' }],
          ['upload_paused', 'warning', { targetName: 'Storage Box', reason: 'cancelled', doneBytes: 300, totalBytes: 1000 }],
        ]);
      });

      it('keeps what it reached when the upload fails', async () => {
        toBox(async (status) => {
          status(300);
          throw new ResticError('backup', 'other', 1, 'Fatal: connection lost');
        });
        expect(await start()).toBe('error');
        expect(upload()).toMatchObject({ doneBytes: 300, totalBytes: 1000 });
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false, lastResult: 'error' });
      });

      it('clears a failed attempt when the next attempt begins; only a failure writes the error again', async () => {
        const daily = { kind: 'daily', time: '03:00' } as const;
        const stateOf = (working: boolean) => pairView(pairs.get(fotos.id, box.id), targets.get(box.id)!, daily, now(), working).state;
        const fails = (): void => toBox(async (status) => {
          status(300);
          throw new ResticError('backup', 'other', 1, 'Fatal: connection lost');
        });
        fails();
        expect(await start()).toBe('error');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false, lastResult: 'error' });
        expect(stateOf(false)).toBe('failed');
        // The next attempt uploads without a fault and makes room: no failure stands while it works, nor after it.
        let during: string | null = null;
        toBox(async (status, signal) => {
          status(400);
          during = stateOf(true);
          makeRoom();
          return endedBy(signal);
        });
        expect(await start()).toBe('ok');
        expect(during).toBe('first_upload');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false, lastResult: null, upload: { doneBytes: 400 } });
        expect(stateOf(false)).toBe('first_upload_paused');
        // A second failed attempt is an error again.
        fails();
        expect(await start()).toBe('error');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: false, lastResult: 'error' });
        expect(stateOf(false)).toBe('failed');
      });

      it('leaves the result of a pair whose first upload is complete as it was when a backup is cancelled', async () => {
        pairs.ensure(fotos.id, box.id);
        pairs.update(fotos.id, box.id, { firstComplete: true, lastResult: 'error', lastSuccessAt: START });
        toBox(async (_status, signal) => {
          controller.abort();
          return endedBy(signal);
        });
        expect(await start()).toBe('cancelled');
        expect(pairs.get(fotos.id, box.id)).toMatchObject({ firstComplete: true, lastResult: 'error' });
        expect(uploading).not.toHaveBeenCalled();
      });

      it('uploads only begun pairs in a run of uploads', async () => {
        begin({ doneBytes: 10 });
        // Dokumente ticked the box just now and never began.
        items.update(dokumente.id, { targetIds: [local.id, box.id] });
        toBox(async () => outcome());
        expect(await start({ kind: 'uploads' }, 'resume')).toBe('ok');
        expect(backedUp()).toEqual([[`item-${fotos.id}`, BOX]]);
        expect(pairs.get(dokumente.id, box.id)).toBeNull();
      });
    });
  });
});

describe('locksSuspect', () => {
  const at = new Date('2026-12-01T10:00:00.000Z');
  const stored = (value: string | null) => ({ get: (key: string) => (key === LOCKS_SUSPECT_SETTING ? value : null) });

  it.each<[string | null, boolean]>([
    ['2026-12-01T10:30:00.000Z', true],
    ['2026-12-01T10:00:00.001Z', true],
    ['2026-12-01T10:00:00.000Z', false],
    ['2026-12-01T09:59:59.999Z', false],
    [null, false],
    ['', false],
    ['kaputt', false],
    // Further ahead than the window: written by a clock that was ahead, it counts for nothing.
    ['2026-12-01T10:30:00.001Z', false],
    ['2027-12-01T10:00:00.000Z', false],
  ])('is true until the stored time %j: %j', (value, suspect) => {
    expect(locksSuspect(stored(value), at)).toBe(suspect);
  });
});

describe('cleanUpHeldBack', () => {
  const MIN = 60_000;
  const at = new Date('2026-12-01T10:00:00.000Z');
  const stored = (value: string | null) => ({ get: (key: string) => (key === LOCKS_SUSPECT_SETTING ? value : null) });
  /** The window ends `ms` after `at`; before it when negative. */
  const ends = (ms: number): string => new Date(at.getTime() + ms).toISOString();

  it('holds back for two refresh intervals of restic after the window', () => {
    expect(CLEAN_UP_HOLD_AFTER_WINDOW_MS).toBe(10 * MIN);
  });

  it.each<[string, string | null, boolean]>([
    ['without a setting', null, false],
    ['with a value that is no time', 'kaputt', false],
    ['one minute before the window ends', ends(MIN), true],
    ['nine minutes after the window ended', ends(-9 * MIN), true],
    ['ten minutes after the window ended', ends(-10 * MIN), false],
    ['eleven minutes after the window ended', ends(-11 * MIN), false],
    ['at a time 30 minutes ahead, when the window has just begun', ends(30 * MIN), true],
    // Further ahead than the window: written by a clock that was ahead, it counts for nothing.
    ['at a time more than 30 minutes ahead', ends(31 * MIN), false],
  ])('%s: %j', (_name, value, held) => {
    expect(cleanUpHeldBack(stored(value), at)).toBe(held);
  });
});
