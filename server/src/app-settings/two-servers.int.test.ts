import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testResticBinary } from '../restic/test-binary.ts';
import type { Item } from '../store/items.ts';
import { effectiveRetention, keepPreview } from '../store/retention.ts';
import type { Target } from '../store/targets.ts';
import { codesOf, installation, TEST_PASSWORD, type Installation } from './connect.test-helper.ts';
import type { AppSettingsDocument } from './types.ts';

// Stage 7, task 7 (Design 2.7, 10 „Zwei Server"): two installations with their own data folders write into one local
// target with the real restic, through their runs and their savers. B is made by connecting to A's target, so both
// back up the same entry under the same host: each run's clean-up removes states of the other too, by the same
// retention. The tests build on each other in their order (one setup, the sequences of Design 10 one after another),
// so that this file stays small: it runs in every run at GitHub.

const MAX_DOCUMENT = 1_000_000;

describe('two servers at one target, with runs and the real restic (stage 7, Design 2.7)', { timeout: 180_000 }, () => {
  let root: string;
  let a: Installation;
  let b: Installation;
  let target: Target;
  let folder: Item;
  /** Every kind-folder state of the entry either installation has seen in the target. */
  const seen = new Map<string, { id: string; time: string }>();
  /** After each sequence: the states the retention keeps that were missing. */
  const losses: { sequence: string; missing: string[] }[] = [];

  const ofA = (): Target => a.targets.get(target.id)!;
  const ofB = (): Target => b.targets.get(target.id)!;
  const folderTags = (): string[] => ['kind-folder', `item-${folder.id}`];

  async function folderStates(): Promise<string[]> {
    const states = await a.states(ofA(), folderTags());
    for (const state of states) seen.set(state.id, { id: state.id, time: state.time });
    return states.map((state) => state.id).sort();
  }

  async function appStates(): Promise<number> {
    return (await a.restic.appSettingsStates(a.service.access(ofA()))).length;
  }

  async function newestDocument(): Promise<AppSettingsDocument> {
    const access = a.service.access(ofA());
    const [newest] = await a.restic.appSettingsStates(access);
    return JSON.parse(await a.restic.readAppSettings(access, newest!.id, { maxBytes: MAX_DOCUMENT, silenceMs: 60_000 })) as AppSettingsDocument;
  }

  /** Design 10: every state of both installations that their retention keeps is still there. */
  async function noteLosses(sequence: string): Promise<void> {
    const present = new Set(await folderStates());
    const kept = keepPreview([...seen.values()], effectiveRetention(a.items.get(folder.id)!, ofA()));
    losses.push({ sequence, missing: [...kept].filter((id) => !present.has(id)) });
  }

  beforeAll(async () => {
    const binary = testResticBinary();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-two-servers-int-')));
    fs.mkdirSync(path.join(root, 'mnt', 'user', 'Dokumente'), { recursive: true });
    fs.writeFileSync(path.join(root, 'mnt', 'user', 'Dokumente', 'brief.txt'), 'Inhalt eines Eintrags');
    const location = path.join(root, 'mnt', 'ziel');
    fs.mkdirSync(location);
    a = installation(root, 'a', binary, TEST_PASSWORD);
    b = installation(root, 'b', binary, null);
    target = await a.service.addLocal('Lokale Platte', location);
    // Cleaned up just now: no clean-up of the target is due in these runs.
    a.targets.setLastPrunedAt(target.id, new Date().toISOString());
    folder = a.items.addFolder(path.join(root, 'mnt', 'user', 'Dokumente'), [], [target.id]);
    expect((await a.run()).result).toBe('ok');

    // B connects with A's emergency key and switches the entry on.
    const found = await b.connect.open({ target: { kind: 'local', name: 'Lokale Platte', location }, secret: TEST_PASSWORD });
    await b.connect.key(found.connectId, a.secrets.emergencyKey());
    await b.connect.finish(found.connectId, { withoutSettings: false }, new Date());
    b.items.update(folder.id, { enabled: true });
    b.targets.setLastPrunedAt(target.id, new Date().toISOString());
    expect(ofB()).toMatchObject({ takenFrom: a.installId(), takenOverAt: null });
    await folderStates();
  }, 120_000);

  afterAll(async () => {
    await a?.close();
    await b?.close();
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("A sees B's takenOverFrom = A and leaves the target out; B sees A after it as other writer and acknowledges", async () => {
    // A runs once more after the connect, before B's first save.
    expect(codesOf(await a.run())).toContain('app_settings_saved');
    expect(ofA().takenOverAt).toBeNull();

    // B backs up and saves, and sees A's state after taking over.
    expect(codesOf(await b.run())).toContain('app_settings_saved');
    expect(ofB()).toMatchObject({ takenOverAt: null, otherWriterAck: null });
    expect(ofB().otherWriterAt).not.toBeNull();
    expect(await newestDocument()).toMatchObject({ installId: b.installId(), takenOverFrom: a.installId(), serverName: 'server-b' });
    expect(b.targets.ackOtherWriter(target.id)).toBe(true);
    expect(ofB().otherWriterAck).toBe(ofB().otherWriterAt);

    // A reads B's document at its next saving and is taken over: the run ends with the step, A writes no document.
    let documents = await appStates();
    const taken = await a.run();
    expect(taken.result).toBe('error');
    expect(codesOf(taken)).toContain('target_taken_over');
    expect(codesOf(taken)).not.toContain('app_settings_saved');
    expect(ofA()).toMatchObject({ takenOverBy: b.installId() });
    expect(ofA().takenOverAt).not.toBeNull();
    expect(await appStates()).toBe(documents);

    // The next run of A leaves the target out: nothing is called there.
    const before = await folderStates();
    documents = await appStates();
    const left = await a.run();
    expect(codesOf(left)).toContain('target_taken_over');
    expect(codesOf(left)).not.toContain('backup_started');
    expect(await folderStates()).toEqual(before);
    expect(await appStates()).toBe(documents);
    await noteLosses('taken over');
  });

  it('take-back: A writes without the check and is not taken over again, also after B wrote in between; B is then taken over', async () => {
    expect(a.targets.takeBack(target.id)).toBe(true);
    expect(ofA()).toMatchObject({ takenOverAt: null, takeBackPending: true, takenFrom: b.installId() });
    // B writes once more between the button and A's next saving.
    expect(codesOf(await b.run())).toContain('app_settings_saved');

    const back = await a.run();
    expect(back.result).toBe('ok');
    expect(codesOf(back)).toContain('app_settings_saved');
    expect(ofA()).toMatchObject({ takenOverAt: null, takeBackPending: false, otherWriterAt: null });
    expect(await newestDocument()).toMatchObject({ installId: a.installId(), takenOverFrom: b.installId() });
    // Not taken over again at the next run, though B's state in between names A as taken over.
    expect(codesOf(await a.run())).toContain('app_settings_saved');
    expect(ofA().takenOverAt).toBeNull();

    // B sees itself taken over by the same rule and leaves the target out from then on.
    expect(codesOf(await b.run())).toContain('target_taken_over');
    expect(ofB()).toMatchObject({ takenOverBy: a.installId() });
    const before = await folderStates();
    expect(codesOf(await b.run())).not.toContain('backup_started');
    expect(await folderStates()).toEqual(before);
    await noteLosses('taken back');
  });

  it('back again only through the button: B takes back and A is taken over', async () => {
    expect(b.targets.takeBack(target.id)).toBe(true);
    expect(codesOf(await b.run())).toContain('app_settings_saved');
    expect(ofB()).toMatchObject({ takenOverAt: null, takeBackPending: false, takenFrom: a.installId() });
    const taken = await a.run();
    expect(codesOf(taken)).toContain('target_taken_over');
    expect(ofA()).toMatchObject({ takenOverBy: b.installId() });
    await noteLosses('back again');
  });

  it('nobody loses a state: after each sequence every kind-folder state of both installations that their retention keeps is there', async () => {
    expect(losses).toEqual([
      { sequence: 'taken over', missing: [] },
      { sequence: 'taken back', missing: [] },
      { sequence: 'back again', missing: [] },
    ]);
    // Each run of a writer that was not taken over made a state: more were seen than any one listing shows.
    expect(seen.size).toBeGreaterThan(1);
    expect(await folderStates()).not.toEqual([]);
  });

  it('a check run never writes a document', async () => {
    const documents = await appStates();
    const checked = await b.check(target.id);
    expect(codesOf(checked)).not.toContain('app_settings_saved');
    expect(codesOf(checked)).not.toContain('target_taken_over');
    expect(await appStates()).toBe(documents);
    expect(ofB().appSettingsSavedAt).not.toBeNull();
  });
});
