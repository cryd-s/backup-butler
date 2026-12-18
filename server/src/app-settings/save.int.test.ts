import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '../limits.ts';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { makeTestRepo } from '../restic/damage.test-helper.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { ensureInstallId } from '../store/app-identity.ts';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { createAppSettingsSaver } from './save.ts';
import type { AppSettingsDocument, AppSettingsOutcome } from './types.ts';

// Stage 7, task 6: two installations, each with its own database, save their settings into one target with the real
// restic (Design 2.7, 10 „Zwei Server"). The target is a folder below the temp folder; no run, no app.

const day = (d: number) => new Date(Date.UTC(2026, 11, d, 3, 0));
const iso = (d: number) => day(d).toISOString();

/** A stand-in for the document of task 4: the saver puts installId, savedAt and takenOverFrom in. */
function standInDocument(serverName: string): AppSettingsDocument {
  return {
    format: 'unraid-backup-einstellungen', version: 1, schemaVersion: 11, appVersion: '0.1.0', savedAt: '', installId: '',
    takenOverFrom: null, serverName, statesHost: 'testserver', tables: { areas: [] },
    secrets: { targets: {}, googleClient: null, notify: {} },
  };
}

interface Installation {
  db: DatabaseSync;
  targets: TargetStore;
  installId: string;
  target: Target;
  lines: string[];
  /** A save as the run makes it, by a saver made now (as after a start of the app: nothing in memory). */
  save(now: Date): Promise<AppSettingsOutcome>;
  /** The same saver for each call (memory kept). */
  saveKept(now: Date): Promise<AppSettingsOutcome>;
  stored(): Target;
}

describe('two installations at one target, with the real restic (stage 7, Design 2.7)', { timeout: 240_000 }, () => {
  let binary: string;
  let tmp: string;
  let access: RepoAccess;
  let client: ResticClient;
  let a: Installation;
  let b: Installation;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  function installation(name: string): Installation {
    const dir = path.join(tmp, name);
    const db = openDatabase(dir);
    const targets = new TargetStore(db, () => day(1));
    const settings = new SettingsStore(db);
    const installId = ensureInstallId(settings);
    const target = targets.add({ name: 'Ziel', kind: 'local', location: access.location, repoId: 'z'.repeat(64) });
    const lines: string[] = [];
    // Each installation has its own cache of restic, as each server has.
    const own = new ResticClient({ binary, cacheDir: path.join(dir, 'cache') });
    const make = () => createAppSettingsSaver({
      restic: own, targets, settings, access: () => access, limits: LIMITS,
      document: { build: () => standInDocument(name) }, statesHost: () => 'testserver', log: (line) => lines.push(line),
    });
    const kept = make();
    const stored = () => targets.get(target.id)!;
    return {
      db, targets, installId, target, lines, stored,
      save: (now) => make().save(stored(), now, new AbortController().signal),
      saveKept: (now) => kept.save(stored(), now, new AbortController().signal),
    };
  }

  /** The document of the newest state of the settings in the target. */
  async function newestDocument(): Promise<AppSettingsDocument> {
    const [newest] = await client.appSettingsStates(access);
    return JSON.parse(await client.readAppSettings(access, newest!.id, { maxBytes: 1_000_000, silenceMs: 60_000 })) as AppSettingsDocument;
  }

  async function folderStates(): Promise<string[]> {
    return (await client.listStates(access, ['kind-folder'])).map((state) => state.id).sort();
  }

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-save-int-'));
    const repo = await makeTestRepo(path.join(tmp, 'ziel'));
    access = repo.access;
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    // A backup of an entry, which no step here may touch.
    await repo.backUp({ 'datei.txt': 'Inhalt eines Eintrags' });
    a = installation('a');
    b = installation('b');
  }, 60_000);

  afterEach(() => {
    a.db.close();
    b.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("A sees B's takenOverFrom = A and is taken over, B sees A after it as other writer", async () => {
    const entries = await folderStates();
    expect(entries).toHaveLength(1);

    expect(await a.save(day(1))).toEqual({ kind: 'saved', savedAt: iso(1), removed: 0 });
    // B connects to the target (Design 3.4, step 6): taken from A, now.
    b.targets.setTakenFrom(b.target.id, a.installId, iso(2));
    // A still runs once before B's first save.
    expect(await a.save(day(3))).toEqual({ kind: 'saved', savedAt: iso(3), removed: 0 });

    // B sees A's state after taking over: other writer, and saves on, naming A as taken over.
    expect(await b.save(day(4))).toEqual({ kind: 'saved', savedAt: iso(4), removed: 0 });
    expect(b.stored()).toMatchObject({ otherWriterAt: iso(3), otherWriterAck: null, takenOverAt: null, appSettingsSavedAt: iso(4) });
    expect(await newestDocument()).toMatchObject({ installId: b.installId, takenOverFrom: a.installId, savedAt: iso(4), serverName: 'b' });

    // A reads B's state and is taken over: it writes nothing.
    const appStates = (await client.appSettingsStates(access)).length;
    expect(await a.save(day(5))).toEqual({ kind: 'taken_over', at: iso(4) });
    expect(a.stored()).toMatchObject({ takenOverAt: iso(4), takenOverBy: b.installId, appSettingsSavedAt: iso(3) });
    expect(await client.appSettingsStates(access)).toHaveLength(appStates);
    // And stays so; the run would leave the target out, the saver alone does nothing either.
    expect(await a.save(day(6))).toEqual({ kind: 'taken_over', at: iso(4) });

    // B goes on and is neither taken over nor warned anew.
    expect(await b.save(day(7))).toMatchObject({ kind: 'saved' });
    expect(b.stored()).toMatchObject({ otherWriterAt: iso(3), takenOverAt: null });

    // Nobody lost a state.
    expect(await folderStates()).toEqual(entries);
    expect(await client.appSettingsStates(access)).toHaveLength(4);
    for (const line of [...a.lines, ...b.lines]) expect(line).not.toContain('unraid-backup-einstellungen');
  });

  it('take-back and back again only through the button', async () => {
    const entries = await folderStates();
    // B took the target over from A, and A has seen it.
    expect(await a.save(day(1))).toMatchObject({ kind: 'saved' });
    b.targets.setTakenFrom(b.target.id, a.installId, iso(2));
    expect(await b.save(day(3))).toMatchObject({ kind: 'saved' });
    expect(await a.saveKept(day(4))).toEqual({ kind: 'taken_over', at: iso(3) });

    // „Hier weiter sichern" on A; B writes once more before A's next save.
    expect(a.targets.takeBack(a.target.id)).toBe(true);
    expect(await b.save(day(5))).toMatchObject({ kind: 'saved' });
    expect(await a.saveKept(day(6))).toEqual({ kind: 'saved', savedAt: iso(6), removed: 0 });
    expect(a.stored()).toMatchObject({
      takenOverAt: null, takenOverBy: null, takenFrom: b.installId, takenFromAt: iso(6), takeBackPending: false, otherWriterAt: null,
    });
    expect(await newestDocument()).toMatchObject({ installId: a.installId, takenOverFrom: b.installId, savedAt: iso(6) });

    // A does not see itself taken over again, also after a restart, though B's state of day 5 names it.
    expect(await a.save(day(7))).toMatchObject({ kind: 'saved' });
    expect(a.stored()).toMatchObject({ takenOverAt: null, otherWriterAt: null });

    // B sees itself taken over by the same rule and stops.
    expect(await b.save(day(8))).toEqual({ kind: 'taken_over', at: iso(7) });
    expect(b.stored()).toMatchObject({ takenOverAt: iso(7), takenOverBy: a.installId });
    expect(await b.save(day(9))).toEqual({ kind: 'taken_over', at: iso(7) });
    expect(await a.saveKept(day(10))).toMatchObject({ kind: 'saved' });
    expect(a.stored()).toMatchObject({ takenOverAt: null, otherWriterAt: null });

    // Back again only with the button on B: then A is taken over.
    expect(b.targets.takeBack(b.target.id)).toBe(true);
    expect(await b.save(day(11))).toEqual({ kind: 'saved', savedAt: iso(11), removed: 0 });
    expect(b.stored()).toMatchObject({ takenFrom: a.installId, takenFromAt: iso(11), takeBackPending: false, takenOverAt: null });
    expect(await a.saveKept(day(12))).toEqual({ kind: 'taken_over', at: iso(11) });
    expect(a.stored()).toMatchObject({ takenOverAt: iso(11), takenOverBy: b.installId });

    // Nobody lost a state: the entry's backup and every state of the settings written (A 1, 6, 7, 10; B 3, 5, 11).
    expect(await folderStates()).toEqual(entries);
    expect(await client.appSettingsStates(access)).toHaveLength(7);
  });
});
