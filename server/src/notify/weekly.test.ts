import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailSettings, HaSettings, RunResult, StatusReason } from '../api-types.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { NotifyStore } from '../store/notify.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import type { StatusView } from '../status/view.ts';
import type { WeeklyInput } from './compose.ts';
import { sendWeeklyIfDue, WEEKLY_SETTING, weeklySlot, type WeeklyDeps } from './weekly.ts';

const EMAIL: EmailSettings = {
  provider: 'other', host: '127.0.0.1', port: 2525, security: 'starttls', user: '', from: 'backup@example.org', to: 'owner@example.org',
};
const HA: HaSettings = { address: 'http://127.0.0.1:8123', service: 'persistent_notification', serviceLabel: 'Hinweis in Home Assistant' };
// Local time only: Monday, 14 December 2026, 08:00 in every time zone.
const MONDAY = new Date(2026, 11, 14, 8, 0);
const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

describe('weekly overview', () => {
  let dir: string;
  let db: DatabaseSync;
  let clock: Date;
  let store: NotifyStore;
  let runs: RunStore;
  let settings: SettingsStore;
  let targets: TargetStore;
  let items: ItemStore;
  let pairs: PairStore;
  let view: StatusView;
  let composed: WeeklyInput[];
  let deps: WeeklyDeps;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-'));
    db = openDatabase(path.join(dir, 'config'));
    clock = MONDAY;
    const now = () => clock;
    store = new NotifyStore(db, now);
    runs = new RunStore(db, now);
    settings = new SettingsStore(db);
    targets = new TargetStore(db, now);
    items = new ItemStore(db);
    pairs = new PairStore(db);
    view = { health: 'ok', reasons: [], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: null };
    composed = [];
    store.saveChannel('email', EMAIL, null);
    store.saveChannel('ha', HA, null);
    deps = {
      status: { get: async () => view }, store, runs, items, targets, pairs, settings, serverName: 'tower',
      compose: { weekly: (input) => { composed.push(input); return { subject: 'Betreff', body: 'Text', shortBody: 'Kurz' }; } },
    };
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A backup run that began at `start` and ended at `end` with `result`. */
  function backup(start: Date, end: Date, result: RunResult, newBytes = 0): void {
    clock = start;
    const id = runs.add('schedule', { kind: 'all' });
    runs.begin(id, { itemCount: 1, areas: ['folders'] });
    clock = end;
    runs.finish(id, result, { newBytes, itemCount: 1, areas: ['folders'] });
  }

  it('goes on Monday at 08:00 local time to each channel with weekly, once', async () => {
    expect(weeklySlot(local(14, 8, 0)).getTime()).toBe(MONDAY.getTime());
    expect(weeklySlot(local(14, 7, 59)).getTime()).toBe(local(7, 8, 0).getTime());
    expect(weeklySlot(local(20, 23, 0)).getTime()).toBe(MONDAY.getTime());
    // The Monday before was sent; Monday 07:59 is not yet the time.
    settings.set(WEEKLY_SETTING, '2026-12-07');
    expect(await sendWeeklyIfDue(deps, local(14, 7, 59))).toBe(0);
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    // E-mail has the weekly overview by default, Home Assistant not.
    expect(store.outbox().map((row) => [row.channel, row.kind, row.subject, row.body, row.shortBody]))
      .toEqual([['email', 'weekly', 'Betreff', 'Text', 'Kurz']]);
    expect(settings.get(WEEKLY_SETTING)).toBe('2026-12-14');
    expect(await sendWeeklyIfDue(deps, local(14, 8, 1))).toBe(0);
    expect(await sendWeeklyIfDue(deps, local(15, 7, 0))).toBe(0);
    expect(store.outbox()).toHaveLength(1);
    // Ticked for Home Assistant, off for e-mail: next Monday only there.
    store.setChoices('ha', { weekly: true });
    store.setChoices('email', { enabled: false });
    expect(await sendWeeklyIfDue(deps, local(21, 8, 0))).toBe(1);
    expect(store.outbox().map((row) => row.channel)).toEqual(['email', 'ha']);
  });

  it('after a start it comes when Monday 08:00 is less than 24 hours ago, else not this week', async () => {
    expect(await sendWeeklyIfDue(deps, local(15, 7, 59))).toBe(1);
    expect(composed[0]!.slot.getTime()).toBe(MONDAY.getTime());
    db.prepare('delete from notify_outbox').run();
    settings.set(WEEKLY_SETTING, '2026-12-07');
    expect(await sendWeeklyIfDue(deps, local(15, 8, 0))).toBe(0);
    expect(store.outbox()).toEqual([]);
  });

  it('counts the backup runs of the 7 days up to the sending time', async () => {
    backup(local(7, 7, 0), local(7, 7, 59), 'ok', 1);                 // before the week
    backup(local(7, 7, 30), local(7, 8, 0), 'ok', 10);                // the first minute of the week
    backup(local(10, 3, 0), local(10, 3, 30), 'warning', 100);
    backup(local(11, 3, 0), local(11, 3, 30), 'error', 1000);
    backup(local(12, 3, 0), local(12, 3, 5), 'cancelled');
    backup(local(13, 3, 0), local(13, 3, 5), 'interrupted');
    backup(local(14, 3, 0), local(14, 3, 40), 'ok', 10_000);          // the night to Monday
    backup(local(14, 8, 0), local(14, 8, 30), 'ok', 100_000);         // after the sending time
    clock = MONDAY;
    const other = runs.add('manual', { kind: 'target', targetId: 'x' }, 'prune');
    runs.finish(other, 'error', { newBytes: 0, itemCount: 0, areas: [] });
    const target = targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(dir, 'ziel'), repoId: 'r1' });
    targets.setSpace(target.id, { freeBytes: 380e9, totalBytes: 4e12 }, MONDAY.toISOString());
    targets.add({ name: 'NAS', kind: 'local', location: path.join(dir, 'nas'), repoId: 'r2' });
    const fotos = items.addFolder(path.join(dir, 'Fotos'), [], [target.id]);
    items.addFolder(path.join(dir, 'Musik'), []);
    items.update(items.addFolder(path.join(dir, 'Filme'), []).id, { enabled: false });
    pairs.ensure(fotos.id, target.id);
    pairs.update(fotos.id, target.id, { lastSuccessAt: local(14, 3, 40).toISOString() });
    const failing: StatusReason = { key: 'docker_unreachable|-|-|-', level: 'error', notify: true, code: 'docker_unreachable' };
    view = { ...view, health: 'error', reasons: [failing] };
    deps.nextBackupAt = async () => local(15, 3, 0).toISOString();

    clock = local(14, 8, 0, );
    expect(await sendWeeklyIfDue(deps, local(14, 8, 0))).toBe(1);
    const [input] = composed;
    expect(input).toMatchObject({
      server: 'tower', health: 'error', open: [failing], runs: 6,
      counts: { ok: 2, warning: 1, error: 1, cancelled: 1, interrupted: 1, newBytes: 11_110 },
      enabled: 2, items: 3, next: local(15, 3, 0).toISOString(),
    });
    expect(input!.targets).toEqual([
      { name: 'Lokale Platte', last: local(14, 3, 40).toISOString(), freeBytes: 380e9, totalBytes: 4e12, checkedAt: null },
      { name: 'NAS', last: null, freeBytes: null, totalBytes: null, checkedAt: null },
    ]);
  });

  it('the week counts as sent only once the message is in the outbox: a state that cannot be read loses nothing', async () => {
    deps.status = { get: async () => { throw new Error('nicht lesbar'); } };
    await expect(sendWeeklyIfDue(deps, MONDAY)).rejects.toThrow();
    expect(settings.get(WEEKLY_SETTING)).toBeNull();
    expect(store.outbox()).toEqual([]);
    deps.status = { get: async () => view };
    expect(await sendWeeklyIfDue(deps, local(14, 8, 1))).toBe(1);
    expect(settings.get(WEEKLY_SETTING)).toBe('2026-12-14');
    // No channel wants it: the week is done all the same.
    settings.delete(WEEKLY_SETTING);
    store.setChoices('email', { weekly: false });
    expect(await sendWeeklyIfDue(deps, local(14, 8, 2))).toBe(0);
    expect(settings.get(WEEKLY_SETTING)).toBe('2026-12-14');
  });

  it('space older than 8 days is not shown as a number', async () => {
    const fresh = targets.add({ name: 'Frisch', kind: 'local', location: path.join(dir, 'frisch'), repoId: 'r1' });
    const old = targets.add({ name: 'Alt', kind: 'local', location: path.join(dir, 'alt'), repoId: 'r2' });
    targets.setSpace(fresh.id, { freeBytes: 1e9, totalBytes: 2e9 }, new Date(MONDAY.getTime() - 8 * 86_400_000 + 60_000).toISOString());
    targets.setSpace(old.id, { freeBytes: 1e9, totalBytes: 2e9 }, new Date(MONDAY.getTime() - 8 * 86_400_000).toISOString());
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    expect(composed[0]!.targets).toEqual([
      { name: 'Frisch', last: null, freeBytes: 1e9, totalBytes: 2e9, checkedAt: null },
      { name: 'Alt', last: null, freeBytes: null, totalBytes: null, checkedAt: null },
    ]);
  });

  it('each target line ends with geprüft am or noch nicht geprüft', async () => {
    const checked = targets.add({ name: 'Geprüft', kind: 'local', location: path.join(dir, 'geprueft'), repoId: 'r1' });
    targets.add({ name: 'Neu', kind: 'local', location: path.join(dir, 'neu'), repoId: 'r2' });
    const damaged = targets.add({ name: 'Beschädigt', kind: 'local', location: path.join(dir, 'beschaedigt'), repoId: 'r3' });
    // A round begun on 1 December at 03:00 and complete the night after: the day it began counts (TargetCheckView).
    targets.beginCheckRound(checked.id, local(1, 3, 0).toISOString());
    targets.checkCompleted(checked.id, local(2, 3, 30).toISOString());
    // Damage found in the first round: no round is complete.
    targets.checkDamaged(damaged.id, local(13, 3, 0).toISOString(), { errors: 1, brokenPacks: 1, repairIndex: false });
    const fotos = items.addFolder(path.join(dir, 'Fotos'), [], [checked.id]);
    pairs.ensure(fotos.id, checked.id);
    pairs.update(fotos.id, checked.id, { lastSuccessAt: local(14, 3, 40).toISOString() });
    targets.setSpace(checked.id, { freeBytes: 380e9, totalBytes: 4e12 }, MONDAY.toISOString());
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    expect(composed[0]!.targets.map((target) => [target.name, target.checkedAt, target.damaged ?? false])).toEqual([
      ['Geprüft', local(1, 3, 0).toISOString(), false], ['Neu', null, false], ['Beschädigt', null, true],
    ]);
    // As the real composer words it: before the full stop of each line.
    delete deps.compose;
    db.prepare('delete from notify_outbox').run();
    settings.delete(WEEKLY_SETTING);
    await sendWeeklyIfDue(deps, MONDAY);
    expect(store.outbox()[0]!.body).toContain([
      'Ziele:',
      '– Geprüft: zuletzt gesichert heute um 03:40, frei 380 GB von 4 TB, geprüft am 1. Dezember.',
      '– Neu: noch nie gesichert, noch nicht geprüft.',
      // Review A2, Minor 3: a damaged target says so, not „noch nicht geprüft".
      '– Beschädigt: noch nie gesichert, bei der Prüfung beschädigte Teile gefunden.',
    ].join('\n'));
  });

  it('a damage found after a complete round says so too, not „geprüft am" (review A2, Minor 3)', async () => {
    const target = targets.add({ name: 'Platte', kind: 'local', location: path.join(dir, 'platte'), repoId: 'r1' });
    targets.beginCheckRound(target.id, local(1, 3, 0).toISOString());
    targets.checkCompleted(target.id, local(2, 3, 30).toISOString());
    targets.checkDamaged(target.id, local(13, 3, 0).toISOString(), { errors: 2, brokenPacks: 1, repairIndex: false });
    delete deps.compose;
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    expect(store.outbox()[0]!.body).toContain('– Platte: noch nie gesichert, bei der Prüfung beschädigte Teile gefunden.');
    expect(store.outbox()[0]!.body).not.toContain('geprüft am');
    // „Jetzt prüfen" with a good round: „geprüft am" again.
    targets.checkCompleted(target.id, local(14, 3, 0).toISOString());
    db.prepare('delete from notify_outbox').run();
    settings.delete(WEEKLY_SETTING);
    await sendWeeklyIfDue(deps, MONDAY);
    expect(store.outbox()[0]!.body).toContain('– Platte: noch nie gesichert, geprüft am 14. Dezember.');
  });

  it('leaves the hidden containers and VMs out of „x of y", and keeps the others', async () => {
    const containers = new ContainerStore(db);
    items.update(containers.ensureItem('Nextcloud').id, { enabled: true });
    containers.ensureItem('MariaDB');
    containers.ensureItem('Redis');
    const uuid = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
    const vms = new VmStore(db, items, new AreaStore(db), settings);
    vms.ensureItem(uuid, 'Windows 11');
    items.addFolder(path.join(dir, 'Musik'), []);
    settings.set('docker_hidden', JSON.stringify(['MariaDB']));
    settings.set('vms_hidden', JSON.stringify([uuid]));
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    // Five rows, two of them hidden and off.
    expect(composed[0]).toMatchObject({ enabled: 2, items: 3 });
  });

  it('a week without a run says so', async () => {
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    expect(composed[0]).toMatchObject({ runs: 0, next: null, targets: [], enabled: 0, items: 0 });
    // And as the real composer words it.
    delete deps.compose;
    db.prepare('delete from notify_outbox').run();
    settings.delete(WEEKLY_SETTING);
    await sendWeeklyIfDue(deps, MONDAY);
    const [row] = store.outbox();
    expect(row!.body).toContain('In dieser Woche lief kein Backup.');
    expect(row!.body).toContain('Kein Backup geplant.');
    expect(row!.subject).toBe('Backup auf tower: Wochenübersicht – alles gesichert');
  });

  it('is built in the language that is stored when it is built (Etappe 14)', async () => {
    delete deps.compose;
    settings.set('language', 'en');
    expect(await sendWeeklyIfDue(deps, MONDAY)).toBe(1);
    const [row] = store.outbox();
    expect(row!.subject).toBe('Backup on tower: Weekly summary – everything backed up');
    expect(row!.body).toContain('No backup ran this week.');
    expect(row!.body).toContain('No backup scheduled.');
    expect(row!.body).not.toContain('Stand jetzt');
  });
});
