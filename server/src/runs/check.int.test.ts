import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunStep } from '../api-types.ts';
import { LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { damagePack, makeTestRepo, packGroup } from '../restic/damage.test-helper.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { openDatabase } from '../store/db.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { checkTargetParts, checkTmpDirOf, type CheckDeps } from './check.ts';

// Stage 7, task 5: the parts of a check against the real restic, in a tiny target below the temp folder that the test
// makes and damages itself. The group of a damaged pack is computed (packGroup, N9), never searched with real checks.

describe('checkTargetParts with the real restic', { timeout: 120_000 }, () => {
  let tmp: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let target: Target;
  let repo: RepoAccess;
  let backUp: (files: Record<string, string>) => Promise<string>;
  let client: ResticClient;
  let subsets: number[];
  let steps: Pick<RunStep, 'level' | 'code' | 'data'>[];

  const now = (): Date => new Date();

  function deps(): CheckDeps {
    return {
      restic: {
        check: (where, request, signal) => {
          subsets.push(request.subset);
          return client.check(where, request, signal);
        },
        snapshots: (where, tags, signal) => client.snapshots(where, tags, signal),
      },
      targets,
      access: () => repo,
      limits: LIMITS,
      tmpDir: checkTmpDirOf(path.join(tmp, 'config')),
      step: (level, code, data) => steps.push({ level, code, data }),
      live: () => {},
    };
  }

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-int-'));
    db = openDatabase(path.join(tmp, 'config'));
    targets = new TargetStore(db, now);
    ({ access: repo, backUp } = await makeTestRepo(path.join(tmp, 'ziel')));
    client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'config', 'cache') });
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: repo.location, repoId: 'a'.repeat(64) });
    subsets = [];
    steps = [];
    // One file of random content: restic stores it in a data pack of its own, the largest pack of the target.
    await backUp({ 'brief.txt': crypto.randomBytes(16 * 1024).toString('base64') });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a damaged repository made by the test ends as damaged after two readings', async () => {
    const group = packGroup(damagePack(repo.location));
    targets.setCheckPercent(target.id, 1);
    db.prepare('update target_checks set next_group = ? where target_id = ?').run(group - 1, target.id);

    expect(await checkTargetParts(deps(), target, now, new AbortController().signal)).toBe('damaged');
    expect(subsets).toEqual([group, group]);
    expect(steps.map((s) => [s.level, s.code])).toEqual([['error', 'check_damaged']]);
    const stored = targets.check(target.id)!;
    expect(stored).toMatchObject({ result: 'damaged', roundStartedAt: null, partsDone: 0, nextGroup: group - 1 });
    expect(stored.damage!.errors).toBeGreaterThan(0);
    expect(stored.damage!.brokenPacks).toBe(1);
  });

  it('a check that finds the target missing or refuses the password ends incomplete, never damaged (review A2, Important 1)', async () => {
    const wrongFile = path.join(tmp, 'falsch.txt');
    fs.writeFileSync(wrongFile, 'falsches-test-passwort', { mode: 0o600 });
    const cases: [RepoAccess, string][] = [
      [{ ...repo, location: path.join(tmp, 'fehlt') }, 'repo_missing'],
      [{ ...repo, passwordFile: wrongFile }, 'wrong_password'],
    ];
    for (const [failing, reason] of cases) {
      steps = [];
      subsets = [];
      // The states are counted at the real target; only check meets the failure (the disk drops between the two).
      const base = deps();
      const failingDeps: CheckDeps = {
        ...base,
        restic: { ...base.restic, check: (_where, request, signal) => base.restic.check(failing, request, signal) },
      };
      expect(await checkTargetParts(failingDeps, target, now, new AbortController().signal), reason).toBe('incomplete');
      // One reading: a failure is not read a second time, as a finding would be.
      expect(subsets, reason).toHaveLength(1);
      expect(steps, reason).toEqual([{ level: 'warning', code: 'check_incomplete', data: { targetName: 'Lokale Platte', reason } }]);
      expect(targets.check(target.id), reason).toMatchObject({ result: null, damage: null, partsDone: 0 });
      expect(targets.check(target.id)!.roundStartedAt, reason).not.toBeNull();
    }
  });

  it('a round of 2 percent checks two parts and turns next_group by 2', async () => {
    targets.setCheckPercent(target.id, 2);
    db.prepare('update target_checks set next_group = 99 where target_id = ?').run(target.id);

    expect(await checkTargetParts(deps(), target, now, new AbortController().signal)).toBe('completed');
    expect(subsets).toEqual([100, 1]);
    expect(steps.map((s) => [s.level, s.code])).toEqual([['info', 'checked']]);
    expect(steps[0]!.data).toMatchObject({ targetName: 'Lokale Platte', percent: 2 });
    expect(targets.check(target.id)).toMatchObject({ result: 'ok', damage: null, nextGroup: 1, roundStartedAt: null, partsDone: 0 });
    expect(targets.check(target.id)!.lastCompleteAt).not.toBeNull();
  });
});
