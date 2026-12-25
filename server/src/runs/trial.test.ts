import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { LIMITS } from '../limits.ts';
import { ResticClient, ResticError, RestoreVerifyError, type RepoAccess, type SnapshotInfo, type TreeEntry } from '../restic/client.ts';
import { damagePack, makeTestRepo } from '../restic/damage.test-helper.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import type { Item } from '../store/items.ts';
import type { Target, TargetCheckRow } from '../store/targets.ts';
import { storeTrial, trialOf } from '../store/trials.ts';
import { TRIAL_ENTRIES, TRIAL_FILES_PER_ENTRY, TRIAL_MAX_FILE_BYTES, trialRestore, trialRow, trialTmpDirOf, type TrialDeps } from './trial.ts';

const target = { id: 't1', name: 'Lokale Platte', kind: 'local' } as Target;
const NOW = new Date('2026-12-24T02:00:00.000Z');

describe('trialRestore (Etappe 21)', () => {
  let tmp: string;
  let steps: Pick<RunStep, 'level' | 'code' | 'data'>[];
  let map: Map<string, string>;
  let settings: TrialDeps['settings'];
  let controller: AbortController;
  const go = (deps: TrialDeps) => trialRestore(deps, target, () => NOW, controller.signal);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-'));
    steps = [];
    map = new Map();
    settings = { get: (key) => map.get(key) ?? null, set: (key, value) => void map.set(key, value) };
    controller = new AbortController();
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const base = (restic: TrialDeps['restic'], access: RepoAccess = { location: '/x', passwordFile: '/y' }): TrialDeps => ({
    restic, settings, access: () => access, limits: LIMITS, tmpDir: trialTmpDirOf(path.join(tmp, 'config')),
    items: { get: (id) => (id.startsWith('gone') ? null : { id, name: `Eintrag ${id}` } as Item) },
    step: (level, code, data) => steps.push({ level, code, data }),
  });

  describe('with stand-ins', () => {
    const state = (item: string, time: string, id = item): SnapshotInfo =>
      ({ id, time, tags: ['kind-folder', `item-${item}`], paths: ['/x'], host: 'h', summary: null });
    const file = (p: string, size: number | null = 3, type = 'file'): TreeEntry =>
      ({ path: p, name: path.basename(p), type, size, mtime: NOW.toISOString() }) as TreeEntry;
    let states: SnapshotInfo[];
    let tree: TreeEntry[];
    let restored: { id: string; files: string[] }[];
    let restic: TrialDeps['restic'];

    beforeEach(() => {
      states = [state('1', '2026-12-01T00:00:00Z')];
      tree = [file('/a/eins.txt'), file('/a/zwei.txt')];
      restored = [];
      restic = {
        snapshots: vi.fn(async () => states),
        walkState: vi.fn(async (_repo, _id, onNode) => {
          for (const node of tree) if (!onNode(node)) return { stopped: true };
          return { stopped: false };
        }),
        restore: vi.fn(async (_repo, id, _root, files, to) => {
          restored.push({ id, files });
          for (const one of files) {
            fs.mkdirSync(path.dirname(path.join(to, one)), { recursive: true });
            fs.writeFileSync(path.join(to, one), 'abc');
          }
          return { restored: files.length, kept: 0, bytes: 3, failed: [], failedCount: 0 };
        }) as TrialDeps['restic']['restore'],
      };
    });

    it('takes the newest state of each entry the app still has, and tells the good end', async () => {
      states = [state('1', '2026-12-01T00:00:00Z', 'alt'), state('1', '2026-12-05T00:00:00Z', 'neu'), state('gone', '2026-12-05T00:00:00Z'),
        { ...state('x', '2026-12-05T00:00:00Z', 'app'), tags: ['kind-app', 'format-1'] }];
      expect(await go(base(restic))).toBe('ok');
      expect(restored).toEqual([{ id: 'neu', files: ['/a/eins.txt', '/a/zwei.txt'] }]);
      expect(steps).toEqual([{ level: 'info', code: 'trial_restored', data: { targetName: 'Lokale Platte', files: 2, entries: 1, seconds: 1 } }]);
      expect(trialOf(settings, 't1')).toEqual({ at: NOW.toISOString(), ok: true, files: 2, entries: 1 });
      expect(fs.existsSync(trialTmpDirOf(path.join(tmp, 'config')))).toBe(false);
    });

    it('draws at most five entries and four files each, never folders, links, empty, large or unnameable files', async () => {
      states = Array.from({ length: 9 }, (_, i) => state(String(i), '2026-12-01T00:00:00Z'));
      tree = [file('/a', null, 'dir'), file('/l', 1, 'symlink'), file('/leer', 0), file('/gross', TRIAL_MAX_FILE_BYTES + 1), file('/zeile\n', 3),
        ...Array.from({ length: 50 }, (_, i) => file(`/d/${i}.txt`))];
      expect(await go(base(restic))).toBe('ok');
      expect(restored).toHaveLength(TRIAL_ENTRIES);
      for (const one of restored) {
        expect(new Set(one.files).size).toBe(TRIAL_FILES_PER_ENTRY);
        expect(one.files.every((name) => name.startsWith('/d/'))).toBe(true);
      }
    });

    it('nothing to try stores and says nothing', async () => {
      tree = [file('/gross', TRIAL_MAX_FILE_BYTES + 1)];
      expect(await go(base(restic))).toBe('nothing');
      states = [];
      expect(await go(base(restic))).toBe('nothing');
      expect(steps).toEqual([]);
      expect(map.size).toBe(0);
    });

    it('a file that fails once and then comes back is no finding; twice it is, and names the entry', async () => {
      const good = vi.mocked(restic.restore).getMockImplementation()!;
      vi.mocked(restic.restore).mockRejectedValueOnce(new RestoreVerifyError(1));
      expect(await go(base(restic))).toBe('ok');
      // The wrong size, and the file missing.
      vi.mocked(restic.restore).mockImplementationOnce(async (...given) => {
        const out = await good(...given);
        fs.appendFileSync(path.join(given[4], '/a/eins.txt'), 'mehr');
        return out;
      }).mockImplementationOnce(async () => ({ restored: 0, kept: 0, bytes: 0, failed: [], failedCount: 0 }));
      steps = [];
      expect(await go(base(restic))).toBe('failed');
      expect(steps).toEqual([{ level: 'error', code: 'trial_failed', data: { targetName: 'Lokale Platte', item: 'Eintrag 1' } }]);
      expect(trialOf(settings, 't1')).toMatchObject({ ok: false, files: 0, entries: 1 });
    });

    it('a target that does not answer is no finding: nothing is stored, what stood stays', async () => {
      storeTrial(settings, 't1', { at: '2026-11-01T00:00:00.000Z', ok: true, files: 1, entries: 1 });
      vi.mocked(restic.restore).mockRejectedValue(new ResticError('restore', 'locked', 11, ''));
      expect(await go(base(restic))).toBe('incomplete');
      expect(steps).toEqual([{ level: 'warning', code: 'trial_incomplete', data: { targetName: 'Lokale Platte', reason: 'locked' } }]);
      expect(trialOf(settings, 't1')?.at).toBe('2026-11-01T00:00:00.000Z');
    });

    it('makes room without a word, and a cancel ends it', async () => {
      const room = new AbortController();
      const told: boolean[] = [];
      const deps = { ...base(restic), checking: (on: boolean) => { told.push(on); return on ? room.signal : null; } };
      vi.mocked(restic.restore).mockImplementationOnce(async () => { room.abort(); throw new ResticError('restore', 'cancelled', null, ''); });
      expect(await go(deps)).toBe('paused');
      expect(told).toEqual([true, false]);
      controller.abort();
      expect(await go(base(restic))).toBe('cancelled');
      expect(steps).toEqual([]);
      expect(map.size).toBe(0);
    });

    it('trialRow counts from the last trial and leaves an open round out', () => {
      const row = { targetId: 't1', roundStartedAt: 'x', lastCompleteAt: 'y', createdAt: 'z' } as TargetCheckRow;
      expect(trialRow(row, settings)).toMatchObject({ roundStartedAt: null, lastCompleteAt: null, createdAt: 'z' });
      storeTrial(settings, 't1', { at: NOW.toISOString(), ok: false, files: 0, entries: 1 });
      expect(trialRow(row, settings).lastCompleteAt).toBe(NOW.toISOString());
    });
  });

  it('with the real restic: files come back, and a damaged target is found', { timeout: 60_000 }, async () => {
    const { access, backUp } = await makeTestRepo(path.join(tmp, 'ziel'));
    await backUp({ 'brief [1]*.txt': crypto.randomBytes(16 * 1024).toString('base64'), 'unter/ä ö.txt': 'hallo' });
    const client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'cache') });
    expect(await go(base(client, access))).toBe('ok');
    expect(steps).toMatchObject([{ code: 'trial_restored', data: { files: 2, entries: 1 } }]);
    damagePack(access.location);
    steps = [];
    expect(await go(base(client, access))).toBe('failed');
    expect(steps).toMatchObject([{ code: 'trial_failed', data: { item: 'Eintrag 1' } }]);
    expect(fs.existsSync(trialTmpDirOf(path.join(tmp, 'config')))).toBe(false);
  });
});
