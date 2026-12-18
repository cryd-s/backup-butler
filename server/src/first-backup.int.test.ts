import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OverviewItem, RunDetail, StepCode } from './api-types.ts';
import { prepareDemo } from './demo/sample.ts';
import { type TestApp, get, makeApp, post, signedIn } from './http/test-helpers.ts';
import { ResticClient, type RepoAccess } from './restic/client.ts';
import { testResticBinary } from './restic/test-binary.ts';

// The first backup as the owner makes it, through the app's own interface and
// with the real restic: account, backup password, target, folder, the
// target for the area, the run, and what the overview, the targets and the
// log say afterwards.

const BACKUP_PASSWORD = 'mein-backup-passwort';

describe('the first backup', { timeout: 300_000 }, () => {
  let t: TestApp;
  let cookie: string;
  let docs: string;

  afterEach(async () => {
    await t.close();
  });

  /** The app with the real restic, the demo's sample folders, an account and the backup password. */
  async function open(): Promise<void> {
    t = makeApp({ restic: true });
    // The data folder <tmp>/config lies beside the data root <tmp>/mnt, as in the demo.
    prepareDemo(path.dirname(t.configDir));
    docs = path.join(t.sharesRoot, 'Dokumente');
    cookie = await signedIn(t.app);
    expect((await post(t.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
  }

  async function addTarget(location: string): Promise<string> {
    const res = await post(t.app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
    expect(res.statusCode).toBe(201);
    return res.json().id;
  }

  async function addFolder(folder: string, excluded: string[]): Promise<OverviewItem> {
    const res = await post(t.app, '/api/items/folders', { path: folder, excluded }, cookie);
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  /** Starts a run of everything, waits for its end and returns it as the log shows it. */
  async function backUp(): Promise<RunDetail> {
    const started = await post(t.app, '/api/runs', { scope: { kind: 'all' } }, cookie);
    expect(started.statusCode).toBe(202);
    await t.queue.idle();
    const res = await get(t.app, `/api/runs/${started.json().runId}`, cookie);
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  function stepData(run: RunDetail, code: StepCode): RunDetail['steps'][number]['data'] {
    const step = run.steps.find((s) => s.code === code);
    expect(step, `${code} in ${JSON.stringify(run.steps)}`).toBeDefined();
    return step!.data;
  }

  it('makes a first backup from account to log', async () => {
    await open();
    const ziel = path.join(t.dataRoot, 'ziel');
    // The folder, added after the only target, ticks it.
    await addTarget(ziel);
    const item = await addFolder(docs, ['Downloads']);

    const run = await backUp();
    expect(run.result).toBe('ok');
    expect(run.steps.map((s) => [s.itemName, s.code])).toEqual([['Dokumente', 'backup_started'], ['Dokumente', 'backup_done'], [null, 'pruned']]);
    // liesmich.txt and two files in each of Verträge, Steuer and Scans; Downloads stays out.
    expect(stepData(run, 'backup_done').files).toBe(7);

    const restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    const access: RepoAccess = { location: ziel, passwordFile: t.secrets.backupPasswordFile() };
    const snaps = await restic.snapshots(access, [`item-${item.id}`]);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.host).toBe('unraid');

    const overview = (await get(t.app, '/api/overview', cookie)).json();
    expect(overview.status).toMatchObject({ health: 'ok', targetCount: 1 });
    expect(overview.areas[0].items[0]).toMatchObject({ sizeBytes: expect.any(Number), pairs: [{ targetName: 'Lokale Platte', state: 'ok' }] });
    expect(overview.running).toBeNull();
    expect((await get(t.app, '/api/targets', cookie)).json()[0].usedBytes).toBeGreaterThan(0);
    expect((await get(t.app, '/api/runs', cookie)).json()).toMatchObject([{ id: run.id, result: 'ok', itemCount: 1 }]);
  });

  it('refuses to back up when the target folder was swapped for an empty one', async () => {
    await open();
    const ziel = path.join(t.dataRoot, 'ziel');
    // The folder, added after the only target, ticks it.
    await addTarget(ziel);
    await addFolder(docs, ['Downloads']);
    fs.rmSync(ziel, { recursive: true, force: true });
    fs.mkdirSync(ziel);

    const run = await backUp();
    expect(run.result).toBe('error');
    expect(run.steps.map((s) => [s.itemName, s.code])).toEqual([['Dokumente', 'target_unreachable']]);
    expect(fs.readdirSync(ziel)).toEqual([]);
    expect((await get(t.app, '/api/overview', cookie)).json().areas[0].items[0]).toMatchObject({ lastBackupAt: null, pairs: [{ targetName: 'Lokale Platte', state: 'failed' }] });
  });

  it('keeps a target inside the backed-up folder out of its own backup', async () => {
    await open();
    const ziel = path.join(docs, 'ziel');
    fs.mkdirSync(ziel);
    // The folder, added after the only target, ticks it.
    await addTarget(ziel);
    await addFolder(docs, []);

    const first = await backUp();
    const second = await backUp();
    expect(first.result).toBe('ok');
    expect(second.result).toBe('ok');
    // The target does not grow into itself: liesmich.txt and two files in each of the four subfolders.
    expect(stepData(second, 'backup_done').files).toBe(stepData(first, 'backup_done').files);
    expect(stepData(first, 'backup_done').files).toBe(9);
  });
});
