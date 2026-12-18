import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SKIP_MARKER } from '../fs/paths.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { codesOf, installation, TEST_PASSWORD, type Installation } from './connect.test-helper.ts';

// Stage 7, task 7 (Design 10 „Verbinden"): installation A backs up and saves its settings into a local target with the
// real restic; installation B, with its own data folder, connects to that target and takes them over. One tiny folder,
// one run: this file runs in every run at GitHub. A second target of A, a USB disk, is checked by B with the real
// TargetService and must stay untouched.

describe('connect with the real restic (stage 7, Design 3)', { timeout: 120_000 }, () => {
  let binary: string;
  let root: string;
  let a: Installation;
  let b: Installation;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-connect-int-')));
    fs.mkdirSync(path.join(root, 'mnt', 'user', 'Dokumente'), { recursive: true });
    fs.writeFileSync(path.join(root, 'mnt', 'user', 'Dokumente', 'brief.txt'), 'Inhalt eines Eintrags');
    fs.mkdirSync(path.join(root, 'mnt', 'ziel'));
    a = installation(root, 'a', binary, TEST_PASSWORD);
    b = installation(root, 'b', binary, null);
  });

  afterEach(async () => {
    await a.close();
    await b.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('installation A backs up and saves settings, installation B connects and shows the same entries, targets and states', async () => {
    const location = path.join(root, 'mnt', 'ziel');
    const target = await a.service.addLocal('Lokale Platte', location);
    a.targets.setLastPrunedAt(target.id, new Date().toISOString());
    // A second target of A, a USB disk without an entry: B checks it while opening (Minor 1 of the review).
    const usbPlace = path.join(root, 'mnt', 'disks', 'platte', 'ziel');
    fs.mkdirSync(usbPlace, { recursive: true });
    const usb = await a.service.addKind('usb', { kind: 'usb', name: 'USB-Platte', location: usbPlace });
    const folder = a.items.addFolder(path.join(root, 'mnt', 'user', 'Dokumente'), [], [target.id]);
    const ran = await a.run();
    expect(ran.result).toBe('ok');
    expect(codesOf(ran)).toContain('app_settings_saved');
    // What stands in the USB folder before B opens, without the marker A wrote (it is written only when missing).
    fs.rmSync(path.join(usbPlace, SKIP_MARKER));
    const usbFiles = (): string[] => (fs.readdirSync(usbPlace, { recursive: true }) as string[]).sort();
    const usbBefore = usbFiles();

    expect(b.connect.allowed(true)).toBe(true);
    const found = await b.connect.open({ target: { kind: 'local', name: 'Lokale Platte', location }, secret: TEST_PASSWORD });
    expect(found).toMatchObject({
      secretKind: 'password', serverName: 'server-a', newServerName: 'server-b', hostDiffers: true,
      counts: { folders: 1, containers: 0, vms: 0, targets: 2 },
      targets: [
        { name: 'Lokale Platte', kind: 'local', first: true, state: 'reachable' },
        { name: 'USB-Platte', kind: 'usb', first: false, state: 'reachable' },
      ],
    });
    await b.connect.key(found.connectId, a.secrets.emergencyKey());
    const finished = await b.connect.finish(found.connectId, { withoutSettings: false }, new Date());
    expect(finished.targets).toHaveLength(2);
    expect(finished.targets).toEqual(expect.arrayContaining([
      { id: target.id, name: 'Lokale Platte', reachable: true }, { id: usb.id, name: 'USB-Platte', reachable: true },
    ]));
    // Opening and „Übernehmen" wrote nothing into the second target: not even the marker.
    expect(usbFiles()).toEqual(usbBefore);
    expect(fs.existsSync(path.join(usbPlace, SKIP_MARKER))).toBe(false);

    // The same entries, all switched off; the same targets with their repositories; the same states, read by B.
    expect(b.items.list().map((item) => [item.id, item.ref, item.enabled, item.targetIds])).toEqual([
      [folder.id, folder.ref, false, [target.id]],
    ]);
    expect(b.targets.get(usb.id)).toMatchObject({ kind: 'usb', location: usbPlace, repoId: usb.repoId });
    const taken = b.targets.list().filter((one) => one.id === target.id);
    expect(taken.map((one) => [one.id, one.name, one.kind, one.location, one.repoId])).toEqual([
      [target.id, 'Lokale Platte', 'local', location, a.targets.get(target.id)!.repoId],
    ]);
    expect(taken[0]).toMatchObject({ takenFrom: a.installId() });
    const tags = ['kind-folder', `item-${folder.id}`];
    const ofA = (await a.states(target, tags)).map((state) => state.id);
    expect(ofA).toHaveLength(1);
    expect((await b.states(taken[0]!, tags)).map((state) => state.id)).toEqual(ofA);
    // B opens the target with the password it took over, as its own runs will.
    expect((await b.service.check(taken[0]!.id)).reachable).toBe(true);
    // Nothing of the connect is left below secrets/tmp.
    const tmpOfB = path.join(b.configDir, 'secrets', 'tmp');
    expect(fs.existsSync(tmpOfB) ? fs.readdirSync(tmpOfB) : []).toEqual([]);
    expect(b.connect.allowed(true)).toBe(false);
    // B has the same password and key as A, and no log line of either names them.
    expect([fs.readFileSync(b.secrets.backupPasswordFile(), 'utf8').trim(), b.secrets.emergencyKey()]).toEqual([TEST_PASSWORD, a.secrets.emergencyKey()]);
    for (const line of [...a.lines, ...b.lines]) {
      expect(line).not.toContain(TEST_PASSWORD);
      expect(line).not.toContain(a.secrets.emergencyKey());
    }
  });
});
