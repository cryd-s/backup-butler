import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunDetail } from '../../api-types.ts';
import { type TestApp, get, makeApp, post, signedIn } from '../../http/test-helpers.ts';
import { Scheduler } from '../../schedule/scheduler.ts';

// A USB-Platte with the real restic, on every system (the design, section 6 „USB-Platte, ohne Platte"): the target in a
// folder below <dataRoot>/disks; the folder renamed („abgezogen") → a run by schedule gives usb_missing and missedAt,
// and nothing is written at the old path; renamed back → the scheduler queues the run, it backs up and empties
// missedAt.

const BACK = 'Eine USB-Platte ist wieder eingehängt; die App holt ihr Backup nach.';

describe('a USB-Platte that is pulled out and plugged in again', () => {
  let t: TestApp;
  let cookie: string;
  let disk: string;
  let away: string;
  let targetId: string;

  beforeAll(async () => {
    t = makeApp({ restic: true });
    cookie = await signedIn(t.app);
    expect((await post(t.app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie)).statusCode).toBe(201);
    disk = path.join(t.dataRoot, 'disks', 'usb');
    away = path.join(t.dataRoot, 'disks', 'usb-abgezogen');
    const location = path.join(disk, 'backup');
    fs.mkdirSync(location, { recursive: true });
    const added = await post(t.app, '/api/targets', { kind: 'usb', name: 'USB-Platte', location }, cookie);
    expect(added.statusCode, added.body).toBe(201);
    targetId = added.json().id;
    const docs = path.join(t.sharesRoot, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'liesmich.txt'), 'hallo');
    // The folder, added after the only target, ticks it.
    expect((await post(t.app, '/api/items/folders', { path: docs, excluded: [] }, cookie)).statusCode).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await t?.close();
  });

  async function lastRun(): Promise<RunDetail> {
    const runs = (await get(t.app, '/api/runs', cookie)).json() as { id: string }[];
    return (await get(t.app, `/api/runs/${runs[0]!.id}`, cookie)).json();
  }

  it('says usb_missing in a run by schedule, notes since when, and writes nothing at the old path', async () => {
    fs.renameSync(disk, away);
    t.queue.enqueue('schedule', { kind: 'target', targetId });
    await t.queue.idle();
    const run = await lastRun();
    expect(run.trigger).toBe('schedule');
    expect(run.steps.map((step) => step.code)).toEqual(['usb_missing']);
    expect(run.steps[0]).toMatchObject({ level: 'warning', data: { targetName: 'USB-Platte', targetKind: 'usb', catchUp: 1 } });
    expect(t.targets.get(targetId)!.missedAt).not.toBeNull();
    expect(fs.existsSync(disk)).toBe(false);
    expect(fs.readdirSync(path.join(t.dataRoot, 'disks'))).toEqual(['usb-abgezogen']);
    const overview = (await get(t.app, '/api/overview', cookie)).json();
    expect(overview.status).toMatchObject({ health: 'warning', reasons: [{ code: 'usb_missing', target: 'USB-Platte', days: 0 }] });
  }, 30_000);

  it('is caught up by the scheduler once it is back: the run backs up and empties missedAt', async () => {
    fs.renameSync(away, disk);
    const lines: string[] = [];
    const scheduler = new Scheduler({
      targets: t.targets, items: t.items, areas: t.areas, pairs: t.pairs, runs: t.runs, queue: t.queue, settings: t.settings,
      setTicker: () => () => {}, log: (line) => lines.push(line),
    });
    try {
      scheduler.start();
      await vi.waitFor(() => expect(lines).toContain(BACK), { timeout: 10_000 });
    } finally {
      scheduler.stop();
    }
    await t.queue.idle();
    const run = await lastRun();
    expect(run).toMatchObject({ trigger: 'schedule', result: 'ok' });
    expect(run.steps.map((step) => step.code)).toContain('backup_done');
    expect(t.targets.get(targetId)!.missedAt).toBeNull();
    expect(lines.filter((line) => line === BACK)).toHaveLength(1);
  }, 30_000);

  it('is taken over as a local folder is, when the disk comes to another app with the same backup password', async () => {
    const other = makeApp({ restic: true });
    try {
      const otherCookie = await signedIn(other.app);
      expect((await post(other.app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, otherCookie)).statusCode).toBe(201);
      const location = path.join(other.dataRoot, 'disks', 'usb', 'backup');
      fs.cpSync(path.join(disk, 'backup'), location, { recursive: true });
      const added = await post(other.app, '/api/targets', { kind: 'usb', name: 'USB-Platte', location }, otherCookie);
      expect(added.statusCode, added.body).toBe(201);
      expect(added.json()).toMatchObject({ kind: 'usb' });
      expect(other.targets.get(added.json().id)).toMatchObject({ kind: 'usb', location, repoId: t.targets.get(targetId)!.repoId });
    } finally {
      await other.close();
    }
  }, 30_000);
});
