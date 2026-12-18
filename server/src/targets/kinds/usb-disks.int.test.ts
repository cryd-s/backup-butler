import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient, RcloneError } from '../../rclone/client.ts';
import { ResticClient } from '../../restic/client.ts';
import { runResticForTest, testResticBinary } from '../../restic/test-binary.ts';
import { treePathOf } from '../../restic/tree-path.ts';
import { SecretStore } from '../../secrets/store.ts';
import { TargetSecrets } from '../../secrets/targets.ts';
import { openDatabase } from '../../store/db.ts';
import { TargetStore } from '../../store/targets.ts';
import { fileSystemTypeOf, TargetService } from '../service.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, whose step ci/usb-disks.sh mounts a disk with NTFS and one with
// exFAT below $RUNNER_TEMP/ub-mnt/disks); skipped where UB_TEST_NTFS_DIR and UB_TEST_EXFAT_DIR are not set, and in CI
// without them it throws. On both: a USB-Platte added as the app adds it, a backup, check --read-data, a restore; then
// the disk is unmounted (ci/usb-disk.sh, sudo umount) while the target stands: it is missing, and nothing is written in
// the empty folder it leaves behind.

interface TestDisks {
  /** The folder below which both are mounted: the app's data root holds it as /mnt holds /mnt/disks. */
  dataRoot: string;
  disks: { name: 'ntfs' | 'exfat'; dir: string }[];
}

function testDisks(): TestDisks | null {
  const ntfs = process.env.UB_TEST_NTFS_DIR ?? '';
  const exfat = process.env.UB_TEST_EXFAT_DIR ?? '';
  if (ntfs === '' || exfat === '') {
    if (process.env.CI === 'true') {
      throw new Error(
        'CI ohne Platten für die Tests: UB_TEST_NTFS_DIR und UB_TEST_EXFAT_DIR fehlen ' +
          '(Schritt \u201ePlatten mit NTFS und exFAT für die Tests\u201c im Job test von .github/workflows/ci.yml).',
      );
    }
    return null;
  }
  const disksRoot = path.dirname(ntfs);
  if (path.basename(disksRoot) !== 'disks' || path.dirname(exfat) !== disksRoot) {
    throw new Error(`UB_TEST_NTFS_DIR und UB_TEST_EXFAT_DIR liegen nicht im selben Ordner disks: ${ntfs}, ${exfat}`);
  }
  return { dataRoot: path.dirname(disksRoot), disks: [{ name: 'ntfs', dir: ntfs }, { name: 'exfat', dir: exfat }] };
}

const found = testDisks();
const SCRIPT = fileURLToPath(new URL('../../../../ci/usb-disk.sh', import.meta.url));
const restoreOpts = { silenceMs: 60_000, verifyMs: (): number => 60_000 };

/** Unmounts or mounts a disk of the tests, as Unassigned Devices does. */
function disk(action: 'unmount' | 'mount', name: string): void {
  execFileSync('bash', [SCRIPT, action, name], { stdio: 'inherit' });
}

/** Every file below `dir` with its contents, by its path with /. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'latin1');
  }
  return out;
}

describe.skipIf(found === null)('a USB-Platte with NTFS and with exFAT', () => {
  // Without the disks the cases are named all the same, and skipped.
  const disks = found?.disks ?? [{ name: 'ntfs', dir: '' }, { name: 'exfat', dir: '' }];
  let binary: string;
  let tmp: string;
  let db: DatabaseSync;
  let targets: TargetStore;
  let secrets: SecretStore;
  let restic: ResticClient;
  let service: TargetService;
  let location: string | null;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-usb-disks-'));
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    db = openDatabase(configDir);
    targets = new TargetStore(db);
    secrets = new SecretStore(configDir);
    secrets.emergencyKey();
    secrets.setBackupPassword('mein-backup-passwort');
    restic = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
    service = new TargetService({
      targets, secrets, restic, dataRoot: found!.dataRoot, configDir, fileSystemType: fileSystemTypeOf,
      rclone: new RcloneClient({ binary: path.join(tmp, 'rclone-gibt-es-nicht'), cacheDir: path.join(tmp, 'cache', 'rclone') }),
      targetSecrets: new TargetSecrets(configDir),
      scanHostKeys: async (): Promise<string> => {
        throw new RcloneError('ssh-keyscan', 'not_installed', null, '');
      },
    });
    location = null;
  });

  // Removing a whole target on ntfs-3g (FUSE) of a busy runner can take longer than the 10 seconds of a hook.
  afterEach(() => {
    db.close();
    if (location !== null) fs.rmSync(location, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  it.each(disks)('backs up, checks every byte and restores on $name, and is missing while unmounted', async ({ name, dir }) => {
    location = path.join(dir, 'backup');
    fs.mkdirSync(location);
    const target = await service.addKind('usb', { kind: 'usb', name: 'USB-Platte', location });
    expect(target).toMatchObject({ kind: 'usb', location });

    const source = path.join(tmp, 'Dokumente');
    fs.mkdirSync(path.join(source, 'Steuer'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Grüße.txt'), 'hallo');
    fs.writeFileSync(path.join(source, 'Steuer', 'beleg.bin'), Buffer.from(Array.from({ length: 2_000_000 }, (_, i) => (i * 7919) % 251)));
    const access = service.access(target);
    const outcome = await restic.backup(access, { paths: [source], excludes: [], tags: ['kind-folder', 'item-i1'], host: 'homeserver' });
    expect(outcome).toMatchObject({ complete: true, files: 2, unreadable: [] });

    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const check = runResticForTest(
      binary, ['check', '--read-data', '--repo', access.location, '--password-file', access.passwordFile, '--cache-dir', path.join(tmp, 'cache')], env,
    );
    expect(check.status, check.stderr).toBe(0);

    const dest = path.join(tmp, 'zurueck');
    fs.mkdirSync(dest);
    const restored = await restic.restore(access, outcome.snapshotId, treePathOf(source), [], dest, 'never', restoreOpts);
    expect(restored).toMatchObject({ failed: [] });
    expect(contents(dest)).toEqual(contents(source));
    expect(await service.check(target.id)).toMatchObject({ reachable: true });

    disk('unmount', name);
    try {
      expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 'usb_missing' });
      // The folder of the mount stays, empty, on the runner's own disk: nothing was written there.
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      disk('mount', name);
    }
    expect(await service.check(target.id)).toMatchObject({ reachable: true });
    // About nine calls of restic, each deriving the key again, two of sudo, on a runner busy with the whole suite.
  }, 120_000);
});
