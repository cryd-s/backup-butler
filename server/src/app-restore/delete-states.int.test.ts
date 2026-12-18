import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { ReadGate } from '../restore/gate.ts';
import { cleanUp } from '../runs/clean-up.ts';
import { RunEvents } from '../runs/events.ts';
import { hostName } from '../runs/runner.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { deleteStates, type DeleteStatesDeps } from './delete-states.ts';

// Deleting single states against the real restic 0.20.0, on a target on a path. The states carry what a run writes:
// kind-folder, item-<id> and name-…, and the host the runner makes of the server's name (F-m4).

const SERVER = 'Tower 1';
const HOST = hostName(SERVER);
const FOTOS = 'fotos-1';
const DOKUMENTE = 'dokumente-1';

describe('deleteStates with the real restic', () => {
  let template: string;
  let client: ResticClient;
  let passwordFile: string;
  /** The ids of each folder's states, oldest first. */
  let made: Record<string, string[]>;

  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let repo: RepoAccess;
  let target: Target;
  let deps: DeleteStatesDeps;

  const reachable = async (): Promise<TargetHealth> => ({ reachable: true, freeBytes: null, totalBytes: null });
  const targetService = { access: (stored: Target): RepoAccess => ({ location: stored.location, passwordFile }), check: reachable };

  beforeAll(async () => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-delete-states-int-'));
    passwordFile = path.join(template, 'passwort');
    fs.writeFileSync(passwordFile, 'ein-langes-test-passwort');
    client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(template, 'cache') });
    const access = { location: path.join(template, 'ziel'), passwordFile };
    await client.init(access);
    made = { [FOTOS]: [], [DOKUMENTE]: [] };
    // Three states of Fotos and two of Dokumente, each after a change, one after the other.
    for (const [itemId, name, count] of [[FOTOS, 'fotos', 3], [DOKUMENTE, 'dokumente', 2]] as const) {
      const folder = path.join(template, 'quellen', name);
      fs.mkdirSync(folder, { recursive: true });
      for (let i = 0; i < count; i++) {
        fs.writeFileSync(path.join(folder, 'datei.txt'), `${name} ${i}`);
        await client.backup(access, { paths: [folder], excludes: [], tags: ['kind-folder', `item-${itemId}`, `name-${name}`], host: HOST });
      }
      const states = await client.snapshots(access, ['kind-folder', `item-${itemId}`]);
      made[itemId] = states.sort((a, b) => Date.parse(a.time) - Date.parse(b.time)).map((state) => state.id);
      expect(made[itemId]).toHaveLength(count);
    }
  }, 60_000);

  afterAll(() => {
    fs.rmSync(template, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Each test on a copy of the target made once: the same states, a store of its own.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-delete-states-int-'));
    fs.cpSync(path.join(template, 'ziel'), path.join(dir, 'ziel'), { recursive: true });
    db = openDatabase(path.join(dir, 'config'));
    const items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    runs = new RunStore(db);
    target = targets.add({ id: 't1', name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'ziel'), repoId: 'c'.repeat(64) });
    repo = targetService.access(target);
    for (const [id, name] of [[FOTOS, 'fotos'], [DOKUMENTE, 'dokumente']] as const) {
      db.prepare(
        `insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids)
         values (?, 'folders', ?, ?, 1, '[]', '2026-11-01T00:00:00.000Z', '["t1"]')`,
      ).run(id, path.join(template, 'quellen', name), name);
    }
    deps = {
      items, pairs, targets, runs, events: new RunEvents(), settings: new SettingsStore(db), serverName: SERVER,
      gate: new ReadGate({ drainMs: 100, waitMs: 100, abortWaitMs: 100, readsPerTarget: () => 2 }),
      targetService, restic: client,
    };
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('deletes two of three states of a folder and leaves the other folder', async () => {
    const [oldest, middle, newest] = made[FOTOS]!;
    pairs.ensure(FOTOS, 't1');
    pairs.update(FOTOS, 't1', { lastSnapshotId: newest!, lastSuccessAt: '2026-11-29T02:10:00.000Z', lastResult: 'ok', firstComplete: true });
    const pair = pairs.get(FOTOS, 't1');
    const end = await deleteStates(deps, { targetId: 't1', itemId: FOTOS, ids: [oldest!, middle!], emptyConfirmed: false }, new AbortController().signal);
    expect(end).toEqual({ ok: true, deleted: 2, remaining: 1, spaceFreedBy: 'next_run' });
    const left = (await client.snapshots(repo, [])).map((state) => state.id).sort();
    expect(left).toEqual([newest!, ...made[DOKUMENTE]!].sort());
    // The newest stayed: the pair is as it was.
    expect(pairs.get(FOTOS, 't1')).toEqual(pair);
    const run = runs.get(runs.list(1)[0]!.id)!;
    expect(run.kind).toBe('delete_states');
    expect(run.steps.map((step) => step.code)).toEqual(['state_deleted', 'state_deleted', 'states_deleted']);
  }, 30_000);

  it('deletes nothing when a ticked state was made by another host', async () => {
    // A real state with both tags of the folder, written by another machine.
    const folder = path.join(template, 'quellen', 'fotos');
    await client.backup(repo, { paths: [folder], excludes: [], tags: ['kind-folder', `item-${FOTOS}`, 'name-fotos'], host: 'anderer-rechner' });
    const before = (await client.snapshots(repo, [])).map((state) => state.id).sort();
    const foreign = (await client.snapshots(repo, ['kind-folder', `item-${FOTOS}`])).find((state) => state.host === 'anderer-rechner');
    expect(foreign).toBeDefined();
    const lines: string[] = [];
    const ids = [made[FOTOS]![0]!, foreign!.id];
    const end = await deleteStates({ ...deps, log: (line) => lines.push(line) }, { targetId: 't1', itemId: FOTOS, ids, emptyConfirmed: true },
      new AbortController().signal);
    // M11: a code of its own for another host (states_changed before).
    expect(end).toEqual({ ok: false, code: 'states_other_host' });
    // Nothing deleted, not even the state of this host.
    expect((await client.snapshots(repo, [])).map((state) => state.id).sort()).toEqual(before);
    expect(lines).toEqual(['Stände löschen: ein Stand trägt einen anderen Rechnernamen']);
  }, 30_000);

  it('leaves the expected number equal to the states in the target, so the next clean-up needs no confirmation', async () => {
    const counted = (await client.snapshots(repo, [])).length;
    targets.setExpectedStates('t1', counted);
    expect(targets.get('t1')!.expectedStates).toBe(counted);
    expect(counted).toBe(5);
    const [oldest] = made[DOKUMENTE]!;
    const end = await deleteStates(deps, { targetId: 't1', itemId: DOKUMENTE, ids: [oldest!], emptyConfirmed: false }, new AbortController().signal);
    expect(end).toMatchObject({ ok: true, deleted: 1, remaining: 1 });
    expect(targets.get('t1')!.expectedStates).toBe((await client.snapshots(repo, [])).length);
    expect(targets.get('t1')!.expectedStates).toBe(4);
    const cleaned = await cleanUp({ targetService, restic: client, targets }, targets.get('t1')!, new AbortController().signal);
    expect(cleaned.kind).not.toBe('states_missing');
    expect(cleaned.kind).toBe('done');
  }, 30_000);
});
