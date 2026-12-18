import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_SETTINGS_KEEP, limitStruck, testLimits, TimeLimitError, type Limits, type TargetCall } from '../limits.ts';
import { ResticError, type RepoAccess } from '../restic/client.ts';
import type { ForgetResult, SnapshotInfo } from '../restic/parse.ts';
import { INSTALL_ID_SETTING } from '../store/app-identity.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { APP_SETTINGS_READS, createAppSettingsSaver, type AppSettingsSaverDeps } from './save.ts';
import type { AppSettingsDocument, AppSettingsSaver } from './types.ts';

// Stage 7, task 6: saving the app's settings into a target after a run, and two servers at one target (Design 2.3, 2.4,
// 2.7). restic is a stand-in here that keeps its states in memory; save.int.test.ts drives the real one.

const MINE = 'inst-a-0000';
const OTHER = 'inst-b-1111';
const THIRD = 'inst-c-2222';

/** Visibly wrong values: the saver must put its own in their place. */
const STAND_IN_DOCUMENT: AppSettingsDocument = {
  format: 'unraid-backup-einstellungen',
  version: 1,
  schemaVersion: 11,
  appVersion: '0.1.0',
  savedAt: '2001-01-01T00:00:00.000Z',
  installId: 'falsche-installation',
  takenOverFrom: 'falsch-uebernommen',
  serverName: 'testserver',
  statesHost: 'testserver',
  tables: { areas: [{ id: 'a1', kind: 'folders' }] },
  secrets: { targets: {}, googleClient: null, notify: {} },
};

const day = (d: number, h = 3, m = 0) => new Date(Date.UTC(2026, 11, d, h, m));
const iso = (d: number, h = 3, m = 0) => day(d, h, m).toISOString();

/** The text of a document of another installation (only the three fields the saver reads count). */
function foreign(installId: string, takenOverFrom: string | null, savedAt: string): string {
  return JSON.stringify({ ...STAND_IN_DOCUMENT, installId, takenOverFrom, savedAt });
}

interface FakeState { info: SnapshotInfo; content: string }

/** restic with its states of the settings in memory; every call notes its name and its signal. */
type SaverRestic = AppSettingsSaverDeps['restic'];

class FakeRestic implements SaverRestic {
  /** Oldest first. */
  states: FakeState[] = [];
  reads: string[] = [];
  calls: { call: string; signal: AbortSignal | undefined }[] = [];
  /** A call that waits for its signal, then fails as restic does on an abort. */
  hang: string | null = null;
  /** The next saveAppSettings throws this. */
  saveError: unknown = null;
  /**
   * Two clocks (I1 of the review): a saved state is stamped with its savedAt, the clock of the server that wrote it,
   * and the list is sorted by that stamp as restic sorts it. Without: stamped and listed in the order written.
   */
  clocks = false;
  private count = 0;

  /** A state written by anyone; gives its id. */
  add(content: string, host = 'testserver', time?: string): string {
    this.count += 1;
    const id = this.count.toString(16).padStart(64, '0');
    this.states.push({
      content,
      info: {
        id, time: time ?? new Date(Date.UTC(2026, 0, 1) + this.count * 1000).toISOString(), tags: ['kind-app', 'format-1'],
        paths: ['/einstellungen.json'], host, summary: null,
      },
    });
    return id;
  }

  /** A state of another installation, written at `savedAt` by its own clock. */
  addForeign(installId: string, takenOverFrom: string | null, savedAt: string): string {
    return this.add(foreign(installId, takenOverFrom, savedAt), 'testserver', savedAt);
  }

  lastContent(): string {
    return this.states.at(-1)!.content;
  }

  /** Told of every call as it begins. */
  onEnter: (call: string) => void = () => {};

  private async enter(call: string, signal: AbortSignal | undefined): Promise<void> {
    this.calls.push({ call, signal });
    this.onEnter(call);
    if (this.hang !== call) return;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    const limit = limitStruck(signal);
    throw new ResticError(call, limit === null ? 'cancelled' : 'timed_out', null, '', limit);
  }

  saveAppSettings = async (_repo: RepoAccess, request: { content: string; host: string }, signal?: AbortSignal) => {
    await this.enter('saveAppSettings', signal);
    if (this.saveError !== null) {
      const err = this.saveError;
      this.saveError = null;
      throw err;
    }
    const stamp = this.clocks ? (JSON.parse(request.content) as { savedAt: string }).savedAt : undefined;
    return { snapshotId: this.add(request.content, request.host, stamp) };
  };

  appSettingsStates = async (_repo: RepoAccess, signal?: AbortSignal): Promise<SnapshotInfo[]> => {
    await this.enter('appSettingsStates', signal);
    const listed = this.states.map((state) => state.info).reverse();
    return this.clocks ? listed.sort((a, b) => Date.parse(b.time) - Date.parse(a.time)) : listed;
  };

  readAppSettings = async (_repo: RepoAccess, id: string, options: { maxBytes: number; silenceMs: number; signal?: AbortSignal }) => {
    await this.enter('readAppSettings', options.signal);
    this.reads.push(id);
    const found = this.states.find((state) => state.info.id === id);
    if (found === undefined) throw new ResticError('dump', 'other', 1, 'no such state');
    return found.content;
  };

  forgetAppSettings = async (_repo: RepoAccess, keepLast: number, signal?: AbortSignal): Promise<ForgetResult> => {
    await this.enter('forgetAppSettings', signal);
    const removed = Math.max(0, this.states.length - keepLast);
    this.states = this.states.slice(removed);
    return { removed, kept: this.states.length };
  };
}

describe('saving the settings into a target (stage 7, Design 2.3, 2.7)', () => {
  let dir: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let settings: SettingsStore;
  let restic: FakeRestic;
  let lines: string[];
  let built: { targetId: string; now: Date }[];
  let limitsAsked: { call: TargetCall; kind: string }[];
  let target: Target;
  let documentError: Error | null;

  /** The shared stand-in, with the states this one process read noted in `reads`. */
  function counted(reads: string[]): AppSettingsSaverDeps['restic'] {
    return {
      saveAppSettings: restic.saveAppSettings, appSettingsStates: restic.appSettingsStates, forgetAppSettings: restic.forgetAppSettings,
      readAppSettings: async (repo, id, options) => {
        reads.push(id);
        return restic.readAppSettings(repo, id, options);
      },
    };
  }

  function saver(limits: Limits = testLimits({}), client: AppSettingsSaverDeps['restic'] = restic): AppSettingsSaver {
    const asked: Limits = { ...limits, of: (call, kind) => {
      limitsAsked.push({ call, kind });
      return limits.of(call, kind);
    } };
    return createAppSettingsSaver({
      restic: client, targets, settings,
      access: (t) => ({ location: t.location, passwordFile: path.join(dir, 'password') }),
      limits: asked,
      document: {
        build: (targetId, now) => {
          if (documentError !== null) throw documentError;
          built.push({ targetId, now });
          return structuredClone(STAND_IN_DOCUMENT);
        },
      },
      statesHost: () => 'testserver',
      log: (line) => lines.push(line),
    });
  }

  const fresh = () => targets.get(target.id)!;
  const run = (s: AppSettingsSaver, now: Date, signal = new AbortController().signal) => s.save(fresh(), now, signal);
  let cleanups: (() => void)[] = [];

  /**
   * Installation B (OTHER) at the same target: its own database, its own clock (the `now` it is given) and its own
   * process; the target under the same id, as a connect keeps it. `reads`: the states B's process read.
   */
  function installationB(takenFrom: string | null, takenFromAt: string | null) {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-save-b-'));
    const bDb = openDatabase(bDir);
    cleanups.push(() => {
      bDb.close();
      fs.rmSync(bDir, { recursive: true, force: true });
    });
    const bTargets = new TargetStore(bDb, () => day(1));
    const bSettings = new SettingsStore(bDb);
    bSettings.set(INSTALL_ID_SETTING, OTHER);
    bTargets.add({ id: target.id, name: 'Platte', kind: 'local', location: target.location, repoId: target.repoId });
    bTargets.setTakenFrom(target.id, takenFrom, takenFromAt);
    const reads: string[] = [];
    const s = createAppSettingsSaver({
      restic: counted(reads), targets: bTargets, settings: bSettings,
      access: (t) => ({ location: t.location, passwordFile: path.join(bDir, 'password') }),
      limits: testLimits({}), document: { build: () => structuredClone(STAND_IN_DOCUMENT) }, statesHost: () => 'testserver',
    });
    return {
      reads, targets: bTargets,
      save: (now: Date) => s.save(bTargets.get(target.id)!, now, new AbortController().signal),
    };
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-save-'));
    db = openDatabase(dir);
    targets = new TargetStore(db, () => day(1));
    settings = new SettingsStore(db);
    settings.set(INSTALL_ID_SETTING, MINE);
    restic = new FakeRestic();
    lines = [];
    built = [];
    limitsAsked = [];
    documentError = null;
    target = targets.add({ name: 'Platte', kind: 'local', location: path.join(dir, 'ziel'), repoId: 'r'.repeat(64) });
  });

  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    cleanups = [];
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('saved: app_settings_saved_at, expected states plus one, minus the removed', async () => {
    targets.setExpectedStates(target.id, 5);
    targets.appSettingsFailed(target.id, iso(2));
    targets.appSettingsFailed(target.id, iso(3));
    const s = saver();

    expect(await run(s, day(4))).toEqual({ kind: 'saved', savedAt: iso(4), removed: 0 });
    expect(fresh()).toMatchObject({
      appSettingsSavedAt: iso(4), appSettingsFailures: 0, appSettingsFailedSince: null, expectedStates: 6,
    });
    expect(restic.states).toHaveLength(1);
    expect(built).toEqual([{ targetId: target.id, now: day(4) }]);

    // 30 states there already: the new one is the 31st, one goes, and the count stays.
    for (let i = 0; i < APP_SETTINGS_KEEP - 1; i += 1) restic.add(foreign(MINE, null, iso(4, 4)));
    targets.setExpectedStates(target.id, 40);
    expect(await run(s, day(5))).toEqual({ kind: 'saved', savedAt: iso(5), removed: 1 });
    expect(fresh()).toMatchObject({ appSettingsSavedAt: iso(5), expectedStates: 40 });
    expect(restic.states).toHaveLength(APP_SETTINGS_KEEP);
    expect(restic.calls.filter((c) => c.call === 'forgetAppSettings')).toHaveLength(2);
  });

  it('a failure counts app_settings_failures and gives failed with the reason, without restic text over the internet', async () => {
    const box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64) });
    const secretText = 'Fatal: sftp u123456@box.example.invalid test-zugang-4711';
    const s = saver();

    restic.saveError = new ResticError('backup', 'locked', 1, secretText);
    const first = await s.save(targets.get(box.id)!, day(4), new AbortController().signal);
    expect(first).toEqual({ kind: 'failed', reason: 'locked', limitMs: null });
    expect(targets.get(box.id)).toMatchObject({ appSettingsFailures: 1, appSettingsFailedSince: iso(4), appSettingsSavedAt: null });

    restic.saveError = new ResticError('backup', 'wrong_password', 1, secretText);
    const second = await s.save(targets.get(box.id)!, day(5), new AbortController().signal);
    expect(second).toEqual({ kind: 'failed', reason: 'wrong_password', limitMs: null });
    expect(targets.get(box.id)).toMatchObject({ appSettingsFailures: 2, appSettingsFailedSince: iso(4) });

    // Neither the answer nor a line of the log holds a word of restic's text; the log names the reason.
    expect(JSON.stringify([first, second])).not.toContain('test-zugang');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain('test-zugang');
      expect(line).not.toContain('example.invalid');
    }
    expect(lines.join('\n')).toContain('wrong_password');

    // A success starts the count anew.
    expect(await s.save(targets.get(box.id)!, day(6), new AbortController().signal)).toMatchObject({ kind: 'saved' });
    expect(targets.get(box.id)).toMatchObject({ appSettingsFailures: 0, appSettingsFailedSince: null, appSettingsSavedAt: iso(6) });

    // A document that cannot be made is a failure too, never a throw.
    documentError = new Error('kaputt');
    expect(await s.save(targets.get(box.id)!, day(7), new AbortController().signal)).toEqual({ kind: 'failed', reason: 'other', limitMs: null });
    expect(targets.get(box.id)).toMatchObject({ appSettingsFailures: 1, appSettingsFailedSince: iso(7) });
  });

  it('a foreign newest state naming my install id after taken_from_at takes the target over', async () => {
    targets.setTakenFrom(target.id, THIRD, iso(3));
    // Before taken_from_at: not a take-over (it is older than this server's own taking over).
    restic.add(foreign(OTHER, MINE, iso(2)));
    expect(await run(saver(), day(4))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenOverAt: null, takenOverBy: null });

    const before = restic.states.length;
    restic.add(foreign(OTHER, MINE, iso(5)));
    expect(await run(saver(), day(6))).toEqual({ kind: 'taken_over', at: iso(5) });
    expect(fresh()).toMatchObject({ takenOverAt: iso(5), takenOverBy: OTHER, appSettingsSavedAt: iso(4), appSettingsFailures: 0 });
    // Nothing was written and nothing removed.
    expect(restic.states).toHaveLength(before + 1);
    expect(restic.calls.filter((c) => c.call === 'saveAppSettings')).toHaveLength(1);

    // A taken-over target is not saved again: no call at all.
    const calls = restic.calls.length;
    expect(await run(saver(), day(7))).toEqual({ kind: 'taken_over', at: iso(5) });
    expect(restic.calls).toHaveLength(calls);
  });

  it('without taken_from_at any such state takes it over', async () => {
    restic.add(foreign(OTHER, MINE, '2020-01-01T00:00:00.000Z'));
    expect(await run(saver(), day(4))).toEqual({ kind: 'taken_over', at: '2020-01-01T00:00:00.000Z' });
    expect(fresh()).toMatchObject({ takenOverAt: '2020-01-01T00:00:00.000Z', takenOverBy: OTHER, appSettingsSavedAt: null });
    expect(restic.states).toHaveLength(1);
  });

  it('a state of taken_from after taken_from_at sets other_writer and the save goes on', async () => {
    targets.setTakenFrom(target.id, OTHER, iso(3));
    // Before taken_from_at: no other writer.
    restic.add(foreign(OTHER, null, iso(2)));
    expect(await run(saver(), day(4))).toMatchObject({ kind: 'saved' });
    expect(fresh().otherWriterAt).toBeNull();

    // A third installation is no other writer either: only the one this server took the target from.
    restic.add(foreign(THIRD, null, iso(5)));
    expect(await run(saver(), day(5, 6))).toMatchObject({ kind: 'saved' });
    expect(fresh().otherWriterAt).toBeNull();

    restic.add(foreign(OTHER, null, iso(6)));
    expect(await run(saver(), day(7))).toEqual({ kind: 'saved', savedAt: iso(7), removed: 0 });
    expect(fresh()).toMatchObject({ otherWriterAt: iso(6), otherWriterAck: null, appSettingsSavedAt: iso(7), takenOverAt: null });
    expect(JSON.parse(restic.lastContent())).toMatchObject({ installId: MINE, savedAt: iso(7), takenOverFrom: OTHER });

    // Confirmed, and written again: the warning is back.
    expect(targets.ackOtherWriter(target.id)).toBe(true);
    restic.add(foreign(OTHER, null, iso(8)));
    expect(await run(saver(), day(9))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ otherWriterAt: iso(8), otherWriterAck: iso(6) });
  });

  it('a state is read only when it is new since the last walk, and every new one, not only the newest', async () => {
    const s = saver();
    expect(await run(s, day(2))).toMatchObject({ kind: 'saved' });
    // Its own state needs no reading.
    expect(restic.reads).toEqual([]);

    const b1 = restic.add(foreign(OTHER, null, iso(3)));
    expect(await run(s, day(4))).toMatchObject({ kind: 'saved' });
    expect(restic.reads).toEqual([b1]);
    expect(await run(s, day(5))).toMatchObject({ kind: 'saved' });
    expect(restic.reads).toEqual([b1]);

    const b2 = restic.add(foreign(OTHER, null, iso(6)));
    const b3 = restic.add(foreign(OTHER, null, iso(6, 4)));
    expect(await run(s, day(7))).toMatchObject({ kind: 'saved' });
    // Both new ones, newest first: the list does not say who wrote a state, nor whose clock stamped it (I1).
    expect(restic.reads).toEqual([b1, b3, b2]);

    // After a restart the newest states are read once, at most APP_SETTINGS_READS of them (its own ones too: this
    // process did not write them), and nothing older.
    const again = saver();
    const listed = restic.states.map((state) => state.info.id).reverse();
    expect(listed.length).toBeGreaterThan(APP_SETTINGS_READS);
    expect(await run(again, day(8))).toMatchObject({ kind: 'saved' });
    expect(restic.reads).toEqual([b1, b3, b2, ...listed.slice(0, APP_SETTINGS_READS)]);
    const count = restic.reads.length;
    expect(await run(again, day(9))).toMatchObject({ kind: 'saved' });
    expect(restic.reads).toHaveLength(count);

    // A state that cannot be read (no document of this app) counts as nobody's; the one below it is read as well.
    const b4 = restic.add(foreign(OTHER, MINE, iso(10)));
    const junk = restic.add('{"etwas": "anderes"}');
    expect(await run(again, day(11))).toEqual({ kind: 'taken_over', at: iso(10) });
    expect(restic.reads.slice(count)).toEqual([junk, b4]);
  });

  it('two clocks: the other\'s newer state stamped before this server\'s own newest still takes it over (I1 a)', async () => {
    restic.clocks = true;
    // B connected from this server (A) yesterday; B's clock goes 3 minutes behind.
    const b = installationB(MINE, iso(1, 2));
    const s = saver();
    // Night 1: A saves at 03:10 by its clock; B at 03:11 real time, stamped 03:08 by its own.
    expect(await run(s, day(1, 3, 10))).toMatchObject({ kind: 'saved' });
    expect(await b.save(day(1, 3, 8))).toMatchObject({ kind: 'saved' });
    // B sees A after its own taking over as the other writer.
    expect(b.targets.get(target.id)).toMatchObject({ otherWriterAt: iso(1, 3, 10) });
    // Night 2: A's own state of night 1 is the newest in the list, B's lies below it: read all the same.
    expect(restic.states.map((state) => state.info.time).sort().at(-1)).toBe(iso(1, 3, 10));
    expect(await run(s, day(2, 3, 10))).toEqual({ kind: 'taken_over', at: iso(1, 3, 8) });
    expect(fresh()).toMatchObject({ takenOverAt: iso(1, 3, 8), takenOverBy: OTHER });
  });

  it('two clocks, take-back with the other\'s clock ahead: the other learns it, and this one is not taken over again by what the other wrote before (I1 b)', async () => {
    restic.clocks = true;
    // B took over from A; B's clock goes 5 minutes ahead.
    const b = installationB(MINE, iso(1, 2));
    const s = saver();
    expect(await b.save(day(1, 3, 15))).toMatchObject({ kind: 'saved' });
    expect(await run(s, day(1, 4))).toEqual({ kind: 'taken_over', at: iso(1, 3, 15) });

    // „Hier weiter sichern" on A. B writes once more before A's first save: 09:57 real time, stamped 10:02.
    expect(targets.takeBack(target.id)).toBe(true);
    const before = restic.add(foreign(OTHER, MINE, iso(2, 9, 30)), 'testserver', iso(2, 9, 30));
    expect(await b.save(day(2, 10, 2))).toMatchObject({ kind: 'saved' });
    // A's first save after it, at 10:00 by its clock: written without the check.
    expect(await run(s, day(2, 10))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenFrom: OTHER, takenFromAt: iso(2, 10), takeBackPending: false });

    // B's next save (11:00 real time, 11:05 by its clock): its own state of 10:02 is the newest in the list, A's of 10:00
    // below it. B reads it and stops.
    expect(await b.save(day(2, 11, 5))).toEqual({ kind: 'taken_over', at: iso(2, 10) });
    const statesBefore = restic.states.length;
    expect(await b.save(day(3, 3, 5))).toEqual({ kind: 'taken_over', at: iso(2, 10) });
    expect(restic.states).toHaveLength(statesBefore);

    // A goes on: B's state of 10:02 stood there before A wrote again, so it neither takes A over nor counts as the other
    // writer, although its savedAt lies after taken_from_at.
    expect(await run(s, day(3, 3))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenOverAt: null, otherWriterAt: null });

    // After a restart only savedAt can tell: a state B wrote before the take-back and stamped before taken_from_at
    // decides nothing. (B's state of 10:02 would: two events closer together than the clocks differ, see the report.)
    restic.states = restic.states.filter((state) => JSON.parse(state.content).savedAt !== iso(2, 10, 2));
    expect(restic.states.some((state) => state.info.id === before)).toBe(true);
    expect(await run(saver(), day(4, 3))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenOverAt: null, otherWriterAt: null });
  });

  it('no state is read twice by one process, and a save with no new foreign state reads nothing (I1 c)', async () => {
    restic.clocks = true;
    // A third installation writes beside this one every night, its clock 3 minutes behind.
    const reads: string[] = [];
    const s = saver(testLimits({}), counted(reads));
    for (let night = 1; night <= 12; night += 1) {
      expect(await run(s, day(night, 3, 10))).toMatchObject({ kind: 'saved' });
      const before = reads.length;
      expect(await run(s, day(night, 3, 20))).toMatchObject({ kind: 'saved' });
      // Its own states only: nothing read.
      expect(reads).toHaveLength(before);
      restic.addForeign(THIRD, null, iso(night, 3, 7));
    }
    expect(reads).toHaveLength(11);
    expect(new Set(reads).size).toBe(reads.length);
  });

  it('the first save after a restart reads at most APP_SETTINGS_READS states, then only new ones (I1 d)', async () => {
    restic.clocks = true;
    for (let night = 1; night <= 6; night += 1) {
      restic.add(foreign(MINE, null, iso(night, 3, 10)), 'testserver', iso(night, 3, 10));
      restic.addForeign(THIRD, null, iso(night, 3, 7));
    }
    const reads: string[] = [];
    const s = saver(testLimits({}), counted(reads));
    expect(await run(s, day(7))).toMatchObject({ kind: 'saved' });
    expect(APP_SETTINGS_READS).toBe(5);
    expect(reads).toHaveLength(APP_SETTINGS_READS);
    // The newest ones, newest first.
    const listed = restic.states.map((state) => state.info).sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).map((state) => state.id);
    expect(reads).toEqual(listed.slice(1, 1 + APP_SETTINGS_READS));
    expect(await run(s, day(8))).toMatchObject({ kind: 'saved' });
    expect(reads).toHaveLength(APP_SETTINGS_READS);
    const next = restic.addForeign(OTHER, MINE, iso(8, 4));
    expect(await run(s, day(9))).toEqual({ kind: 'taken_over', at: iso(8, 4) });
    expect(reads).toEqual([...listed.slice(1, 1 + APP_SETTINGS_READS), next]);
  });

  it('after take-back the first save writes without the check, and an older state of the other in between counts neither as take-over nor as other writer', async () => {
    const s = saver();
    restic.add(foreign(OTHER, MINE, iso(2)));
    expect(await run(s, day(3))).toEqual({ kind: 'taken_over', at: iso(2) });

    // „Hier weiter sichern"; the other one writes once more before this server's next save.
    expect(targets.takeBack(target.id)).toBe(true);
    restic.add(foreign(OTHER, MINE, iso(4)));
    const reads = restic.reads.length;
    const lists = restic.calls.filter((c) => c.call === 'appSettingsStates').length;

    expect(await run(s, day(5))).toEqual({ kind: 'saved', savedAt: iso(5), removed: 0 });
    // Without the check: no read. One list only, so that what stood there before this state counts as seen (I1).
    expect(restic.reads).toHaveLength(reads);
    expect(restic.calls.filter((c) => c.call === 'appSettingsStates')).toHaveLength(lists + 1);
    expect(fresh()).toMatchObject({
      takeBackPending: false, takenFrom: OTHER, takenFromAt: iso(5), takenOverAt: null, takenOverBy: null,
      otherWriterAt: null, appSettingsSavedAt: iso(5),
    });
    expect(JSON.parse(restic.lastContent())).toMatchObject({ installId: MINE, takenOverFrom: OTHER, savedAt: iso(5) });

    // The next saves, also after a restart, see themselves neither taken over nor beside another writer.
    expect(await run(s, day(6))).toMatchObject({ kind: 'saved' });
    expect(await run(saver(), day(7))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenOverAt: null, otherWriterAt: null, takenFromAt: iso(5) });

    // Even read, the state in between is older than taken_from_at: it decides nothing.
    const pending = saver();
    restic.states.push(restic.states.splice(1, 1)[0]!);   // the state of iso(4) listed as the newest
    expect(JSON.parse(restic.lastContent())).toMatchObject({ installId: OTHER, savedAt: iso(4) });
    expect(await run(pending, day(8))).toMatchObject({ kind: 'saved' });
    expect(fresh()).toMatchObject({ takenOverAt: null, otherWriterAt: null });
  });

  it('the document carries takenOverFrom of this target', async () => {
    expect(await run(saver(), day(2))).toMatchObject({ kind: 'saved' });
    expect(JSON.parse(restic.lastContent())).toEqual({ ...STAND_IN_DOCUMENT, installId: MINE, savedAt: iso(2), takenOverFrom: null });
    expect(restic.states.at(-1)!.info.host).toBe('testserver');

    targets.setTakenFrom(target.id, OTHER, iso(2, 5));
    expect(await run(saver(), day(3))).toMatchObject({ kind: 'saved' });
    expect(JSON.parse(restic.lastContent())).toEqual({ ...STAND_IN_DOCUMENT, installId: MINE, savedAt: iso(3), takenOverFrom: OTHER });
  });

  it('no call takes longer than limits.of appSettings', async () => {
    const limits = testLimits({ of: (call) => (call === 'appSettings' ? 40 : 3_600_000) });
    restic.add(foreign(OTHER, null, iso(1)));

    for (const call of ['appSettingsStates', 'readAppSettings', 'saveAppSettings'] as const) {
      restic.hang = call;
      expect(await run(saver(limits), day(2))).toEqual({ kind: 'failed', reason: 'timed_out', limitMs: 40 });
    }
    // A clean-up of the settings that strikes its limit leaves the saved state: saved, nothing removed.
    restic.hang = 'forgetAppSettings';
    expect(await run(saver(limits), day(3))).toEqual({ kind: 'saved', savedAt: iso(3), removed: 0 });

    // Every call had a signal that its limit ended, and the limit was that of appSettings for this kind.
    for (const { signal } of restic.calls) {
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBeInstanceOf(TimeLimitError);
      expect((signal?.reason as TimeLimitError).limitMs).toBe(40);
    }
    expect(limitsAsked.length).toBeGreaterThan(0);
    expect(limitsAsked.every((a) => a.call === 'appSettings' && a.kind === 'local')).toBe(true);
    expect(fresh()).toMatchObject({ appSettingsFailures: 0, appSettingsSavedAt: iso(3) });
  });

  it('a state whose reading failed is read again at the next save', async () => {
    const s = saver(testLimits({ of: () => 40 }));
    const b1 = restic.add(foreign(OTHER, MINE, iso(1)));
    restic.hang = 'readAppSettings';
    expect(await run(s, day(2))).toEqual({ kind: 'failed', reason: 'timed_out', limitMs: 40 });
    restic.hang = null;
    expect(await run(s, day(3))).toEqual({ kind: 'taken_over', at: iso(1) });
    expect(restic.calls.filter((c) => c.call === 'readAppSettings')).toHaveLength(2);
    expect(restic.reads).toEqual([b1]);
  });

  it('a cancel of the run is no failure that counts', async () => {
    restic.hang = 'saveAppSettings';
    const stop = new AbortController();
    restic.onEnter = (call) => {
      if (call === 'saveAppSettings') stop.abort();
    };
    expect(await run(saver(), day(2), stop.signal)).toEqual({ kind: 'failed', reason: 'other', limitMs: null });
    expect(fresh()).toMatchObject({ appSettingsFailures: 0, appSettingsFailedSince: null });
  });
});
