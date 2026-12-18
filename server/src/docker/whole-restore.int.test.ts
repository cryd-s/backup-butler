import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StepCode } from '../api-types.ts';
import { LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { applyWhole, placesOfWhole, readJournal, type WholeApplyDeps, type WholeOutcome } from './whole-restore.ts';

// The whole restore of a container with the real restic 0.20.0 (P48): a folder with two files and a single file, both
// set aside and restored from the state in their parent; a neighbour in the same parent stays as it is.

const windows = process.platform === 'win32';
const TAGS = ['kind-docker', 'item-c1', 'name-nc'];
const AT = new Date(2026, 11, 5, 10, 12, 30);
const STAMP = '2026-12-05-1012';
const TEMPLATE = Buffer.from('<Container><Name>nc</Name><Config Name="Pass">ub-test-geheim-1</Config></Container>');

/** Every file below `dir` with its content; a folder as '<name>/'. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, rel: string): void => {
    for (const name of fs.readdirSync(at).sort()) {
      const full = path.join(at, name);
      const key = rel === '' ? name : `${rel}/${name}`;
      if (fs.lstatSync(full).isDirectory()) {
        out[`${key}/`] = '';
        walk(full, key);
      } else out[key] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

describe('the whole restore of a container with the real restic', () => {
  let binary: string;
  let tmp: string;
  let dataRoot: string;
  let appdata: string;
  let nc: string;
  let conf: string;
  let other: string;
  let templatesDir: string;
  let client: ResticClient;
  let repo: RepoAccess;
  let db: DatabaseSync;
  let settings: SettingsStore;
  let containers: ContainerStore;
  let itemId: string;
  let stateId: string;
  let steps: StepCode[];

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-whole-int-')));
    dataRoot = path.join(tmp, 'data');
    // Three parts below the data root at least (a share's top folder is never a place): data/user/appdata/nc.
    appdata = path.join(dataRoot, 'user', 'appdata');
    nc = path.join(appdata, 'nc');
    conf = path.join(appdata, 'nc.conf');
    other = path.join(appdata, 'other');
    templatesDir = path.join(tmp, 'templates');
    fs.mkdirSync(nc, { recursive: true });
    fs.mkdirSync(other);
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(nc, 'config.php'), 'stand config');
    fs.writeFileSync(path.join(nc, 'data.db'), 'stand daten');
    fs.writeFileSync(conf, 'stand conf');
    fs.writeFileSync(path.join(other, 'fremd.txt'), 'nachbar');
    if (!windows) {
      fs.chmodSync(path.join(nc, 'config.php'), 0o640);
      fs.chmodSync(nc, 0o750);
      fs.chmodSync(appdata, 0o755);
    }
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    await client.init(repo);
    stateId = (await client.backup(repo, { paths: [nc, conf], excludes: [], tags: TAGS, host: 'homeserver' })).snapshotId;
    // Changed since the backup.
    fs.writeFileSync(path.join(nc, 'config.php'), 'heute config');
    fs.writeFileSync(path.join(nc, 'neu.txt'), 'heute neu');
    fs.writeFileSync(conf, 'heute conf');
    if (!windows) {
      fs.chmodSync(path.join(nc, 'config.php'), 0o600);
      // The parent is restic's target: its own rights are not the state's business.
      fs.chmodSync(appdata, 0o751);
    }
    db = openDatabase(path.join(tmp, 'config'));
    settings = new SettingsStore(db);
    containers = new ContainerStore(db, () => AT);
    itemId = containers.ensureItem('nc').id;
    steps = [];
  }, 60_000);

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function deps(over: Partial<WholeApplyDeps> = {}): WholeApplyDeps {
    return {
      restic: client, repo, settings, containers, dataRoot, marked: () => [], templatesDir, limits: LIMITS,
      log: () => undefined, now: () => AT, record: (_level, code) => steps.push(code), ...over,
    };
  }

  async function whole(id: string, over: Partial<WholeApplyDeps> = {}, signal = new AbortController().signal): Promise<WholeOutcome> {
    const places = await placesOfWhole(
      { dataRoot, marked: () => [], signal: new AbortController().signal },
      [{ path: nc, type: 'dir' }, { path: conf, type: 'file' }],
    );
    return applyWhole(deps(over), {
      runId: 'r1', itemId, name: 'nc', stateId: id, places, noCopy: false, template: TEMPLATE, templatesMounted: true,
    }, signal);
  }

  it('sets both aside, restores the state with its rights, leaves the neighbour, writes the missing template', { timeout: 30_000 }, async () => {
    const otherBefore = fs.statSync(path.join(other, 'fremd.txt')).mtimeMs;
    const outcome = await whole(stateId);
    expect(outcome.kind).toBe('done');
    expect(tree(appdata)).toEqual({
      'nc/': '', 'nc/config.php': 'stand config', 'nc/data.db': 'stand daten',
      'nc.conf': 'stand conf',
      [`nc.alt-${STAMP}/`]: '', [`nc.alt-${STAMP}/config.php`]: 'heute config', [`nc.alt-${STAMP}/data.db`]: 'stand daten',
      [`nc.alt-${STAMP}/neu.txt`]: 'heute neu',
      [`nc.conf.alt-${STAMP}`]: 'heute conf',
      'other/': '', 'other/fremd.txt': 'nachbar',
    });
    expect(fs.statSync(path.join(other, 'fremd.txt')).mtimeMs).toBe(otherBefore);
    if (!windows) {
      expect(fs.statSync(path.join(nc, 'config.php')).mode & 0o777).toBe(0o640);
      expect(fs.statSync(nc).mode & 0o777).toBe(0o750);
      expect(fs.statSync(appdata).mode & 0o777).toBe(0o751);
    }
    expect(containers.setAsideOf(itemId).map((row) => row.path)).toEqual([`${nc}.alt-${STAMP}`, `${conf}.alt-${STAMP}`]);
    expect(fs.readFileSync(path.join(templatesDir, 'my-nc.xml'))).toEqual(TEMPLATE);
    expect(steps).toEqual(['whole_restore_set_aside', 'whole_restore_set_aside', 'template_written', 'whole_restore_done']);
    expect(readJournal(settings)).toBeNull();
  });

  it('a state that is not there: undone, the data as before the call, nothing half written', { timeout: 30_000 }, async () => {
    fs.writeFileSync(path.join(templatesDir, 'my-nc.xml'), 'die heutige');
    const before = tree(appdata);
    const outcome = await whole('b'.repeat(64));
    expect(outcome).toEqual({ kind: 'undone' });
    expect(tree(appdata)).toEqual(before);
    expect(containers.setAsideOf(itemId)).toEqual([]);
    expect(steps).toEqual([
      'whole_restore_set_aside', 'whole_restore_set_aside', 'whole_restore_failed', 'whole_restore_undone', 'whole_restore_undone',
    ]);
    expect(fs.readFileSync(path.join(templatesDir, 'my-nc.xml'), 'utf8')).toBe('die heutige');
  });

  it('cancelled after the first path: what was restored lies as .unvollstaendig-, both back as before', { timeout: 30_000 }, async () => {
    const before = tree(appdata);
    const cancel = new AbortController();
    const restic: WholeApplyDeps['restic'] = {
      restore: async (...args) => {
        const outcome = await client.restore(...args);
        cancel.abort(new Error('abgebrochen'));
        return outcome;
      },
    };
    const outcome = await whole(stateId, { restic }, cancel.signal);
    expect(outcome).toEqual({ kind: 'undone' });
    expect(tree(appdata)).toEqual({
      ...before,
      [`nc.unvollstaendig-${STAMP}/`]: '', [`nc.unvollstaendig-${STAMP}/config.php`]: 'stand config',
      [`nc.unvollstaendig-${STAMP}/data.db`]: 'stand daten',
    });
    expect(containers.setAsideOf(itemId).map((row) => row.path)).toEqual([`${nc}.unvollstaendig-${STAMP}`]);
    expect(steps).not.toContain('whole_restore_failed');
    expect(fs.readdirSync(templatesDir)).toEqual([]);
  });
});
