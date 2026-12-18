import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDocker } from '../docker/fake.ts';
import { expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import type { DockerRunDeps } from '../docker/group-run.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS, VM_LIMITS } from '../limits.ts';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { serveS3ForTest, type ServedS3 } from '../rclone/test-serve-s3.ts';
import { ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { AreaStore } from '../store/areas.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type S3Settings, type Target } from '../store/targets.ts';
import { VmStore } from '../store/vms.ts';
import { TargetService } from '../targets/service.ts';
import { FakeVm } from '../vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from '../vm/hold.ts';
import { expectNoVmLeftOff } from '../vm/hold.test-helper.ts';
import { RunEvents } from './events.ts';
import { runBackup, type RunnerDeps } from './runner.ts';

// Runs with S3 targets (design of 4.12.2026, section 4), with the real restic 0.20.0 and rclone 1.76.0 against
// `rclone serve s3` on 127.0.0.1 (over http://, s3Http), the S3 targets made by the real TargetService as the form makes
// them; containers and VMs are the stand-ins of Docker and libvirt. S3 is a target over the internet: a target in the
// house is the source, S3 gets a copy; a second S3 target gets its copy from the first over [quelle] (SD3). Never wait
// for a percent: the end of `runBackup` is the end. Nothing stays stopped, nothing stays off, also when a run fails.

const PASSWORD = 'ub-test-kopie-geheim';
const SECRET = 'ub-test-geheim-1';
const HOST = 'homeserver';
const MIB = 1024 * 1024;

/** The parts the S3 tests share: the store, the targets service with the real programs, the servers. */
interface Kit {
  tmp: string;
  dataRoot: string;
  configDir: string;
  db: DatabaseSync;
  items: ItemStore;
  targets: TargetStore;
  pairs: PairStore;
  runs: RunStore;
  settings: SettingsStore;
  units: StoppedUnitStore;
  client: ResticClient;
  service: TargetService;
  targetSecrets: TargetSecrets;
  servers: ServedS3[];
  lines: string[];
}

let resticBinary: string;
let rcloneBinary: string;

beforeAll(() => {
  resticBinary = testResticBinary();
  rcloneBinary = testRcloneBinary();
}, 60_000);

function makeKit(prefix: string): Kit {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const dataRoot = path.join(tmp, 'mnt');
  const configDir = path.join(dataRoot, 'user', 'appdata', 'app');
  fs.mkdirSync(configDir, { recursive: true });
  const db = openDatabase(configDir);
  const targets = new TargetStore(db);
  const secrets = new SecretStore(configDir);
  secrets.emergencyKey();
  secrets.setBackupPassword(PASSWORD);
  const client = new ResticClient({ binary: resticBinary, cacheDir: path.join(tmp, 'cache') });
  const targetSecrets = new TargetSecrets(configDir);
  const lines: string[] = [];
  const service = new TargetService({
    targets, secrets, restic: client, dataRoot, configDir,
    rclone: new RcloneClient({ binary: rcloneBinary, cacheDir: path.join(configDir, 'cache', 'rclone') }),
    targetSecrets, scanHostKeys: async () => '', log: (line) => lines.push(line), s3Http: true,
  });
  return {
    tmp, dataRoot, configDir, db, items: new ItemStore(db), targets, pairs: new PairStore(db), runs: new RunStore(db),
    settings: new SettingsStore(db), units: new StoppedUnitStore(db), client, service, targetSecrets, servers: [], lines,
  };
}

/** A new `rclone serve s3` with one bucket of its own and keys of its own. */
async function serve(kit: Kit, bucket: string): Promise<ServedS3> {
  const served = await serveS3ForTest(path.join(kit.tmp, `server-${bucket}`), rcloneBinary, { buckets: [bucket] });
  kit.servers.push(served);
  return served;
}

/** An S3 target made as the form makes it („Anderer Anbieter"), cleaned up just now: no clean-up is due. */
async function addS3(kit: Kit, name: string, served: ServedS3): Promise<Target> {
  const made = await kit.service.addKind('s3', {
    kind: 's3', name, provider: 'other', endpoint: served.endpoint, bucket: served.bucket,
    accessKeyId: served.accessKeyId, secretAccessKey: served.secretAccessKey, path: 'unraid-backup',
  });
  kit.targets.setLastPrunedAt(made.id, new Date().toISOString());
  await new Promise((resolve) => setTimeout(resolve, 5));
  return made;
}

async function addDisk(kit: Kit, name: string, folder: string): Promise<Target> {
  const place = path.join(kit.dataRoot, folder, 'backup');
  fs.mkdirSync(place, { recursive: true });
  const made = await kit.service.addLocal(name, place);
  kit.targets.setLastPrunedAt(made.id, new Date().toISOString());
  await new Promise((resolve) => setTimeout(resolve, 5));
  return made;
}

/** The name of the target restic was given at `location`: its own access, or an S3 source read over rclone:quelle. */
function nameOf(kit: Kit, location: string): string {
  for (const target of kit.targets.list()) {
    if (kit.service.access(target).location === location) return target.name;
    const s = target.settings as Partial<S3Settings>;
    if (target.kind === 's3' && location === `rclone:quelle:${s.bucket}/${s.path}`) return target.name;
  }
  return location;
}

async function closeKit(kit: Kit): Promise<void> {
  for (const served of kit.servers) await served.close();
  // The keys go into no log line.
  for (const served of kit.servers) {
    expect(kit.lines.join('\n')).not.toContain(served.secretAccessKey);
    expect(kit.lines.join('\n')).not.toContain(served.accessKeyId);
  }
  kit.db.close();
  fs.rmSync(kit.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** The key of every server in no step of the run. */
function expectNoKey(kit: Kit, runId: string): void {
  const run = JSON.stringify(kit.runs.get(runId));
  for (const served of kit.servers) {
    expect(run).not.toContain(served.secretAccessKey);
    expect(run).not.toContain(served.accessKeyId);
  }
}

describe('runBackup with S3: a container', { timeout: 120_000 }, () => {
  let kit: Kit;
  let fake: FakeDocker;
  let docker: DockerRunDeps;
  let nextcloud: Item;
  let seen: string[];
  const ops = (op: string): number => fake.calls.filter((call) => call.op === op).length;
  const statesIn = (target: Target): Promise<SnapshotInfo[]> => kit.client.snapshots(kit.service.access(target), ['kind-docker', `item-${nextcloud.id}`]);

  beforeEach(() => {
    kit = makeKit('ub-runner-s3-int-');
    const appdata = path.join(kit.dataRoot, 'user', 'appdata');
    const nextcloudDir = path.join(appdata, 'nextcloud');
    fs.mkdirSync(path.join(nextcloudDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(nextcloudDir, 'config', 'config.php'), 'stand config');
    fs.writeFileSync(path.join(nextcloudDir, 'daten.txt'), 'stand daten');
    const templatesDir = path.join(kit.tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), `<Container><Name>nextcloud</Name><Config Name="DB_PASS">${SECRET}</Config></Container>`);
    fake = new FakeDocker({
      containers: [{ name: 'nextcloud', env: [`DB_PASS=${SECRET}`], mounts: [{ type: 'bind', source: nextcloudDir, destination: '/config', rw: true }] }],
      ownName: 'unraid-backup', stoppedUnits: kit.units,
    });
    docker = {
      engine: fake, stoppedUnits: kit.units, containers: new ContainerStore(kit.db), dataRoot: kit.dataRoot, metaRoot: path.join(kit.tmp, 'shm'),
      templatesDir, checkTmpfs: false, limits: DOCKER_LIMITS, sleep: async () => {}, log: (line) => void kit.lines.push(line),
    };
    nextcloud = docker.containers.ensureItem('nextcloud');
    seen = [];
    const realBackup = kit.client.backup.bind(kit.client);
    vi.spyOn(kit.client, 'backup').mockImplementation(async (repo, request, ...rest) => {
      seen.push(`backup ${nameOf(kit, repo.location)}: ${fake.stateOf('nextcloud')}`);
      return realBackup(repo, request, ...rest);
    });
    const realCopy = kit.client.copy.bind(kit.client);
    vi.spyOn(kit.client, 'copy').mockImplementation(async (dest, source, ...rest) => {
      seen.push(`copy ${nameOf(kit, source.location)}>${nameOf(kit, dest.location)}: ${fake.stateOf('nextcloud')}`);
      return realCopy(dest, source, ...rest);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeKit(kit);
    expect(hangingFileCalls()).toBe(0);
  }, 30_000);

  function deps(): RunnerDeps {
    return {
      items: kit.items, targets: kit.targets, pairs: kit.pairs, runs: kit.runs, targetService: kit.service, restic: kit.client,
      serverName: HOST, configDir: kit.configDir, sharesRoot: path.join(kit.dataRoot, 'user'), events: new RunEvents(),
      log: (line) => void kit.lines.push(line), docker,
    };
  }

  async function run(): Promise<{ result: string; id: string }> {
    await noteRunning(fake);
    const scope = { kind: 'item', itemId: nextcloud.id } as const;
    const id = kit.runs.add('manual', scope);
    const result = await runBackup(deps(), id, { scope, trigger: 'manual' }, new AbortController().signal);
    return { result, id };
  }

  it('a container with the local disk and S3 is stopped once and S3 gets a copy', async () => {
    const disk = await addDisk(kit, 'Lokale Platte', 'disk1');
    const s3 = await addS3(kit, 'S3', await serve(kit, 'ub-test-a'));
    expect(s3.chunkerFrom).toBe(disk.id);
    nextcloud = kit.items.update(nextcloud.id, { enabled: true, targetIds: [disk.id, s3.id] });

    const { result, id } = await run();
    expect(result).toBe('ok');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(seen).toEqual(['backup Lokale Platte: exited', 'copy Lokale Platte>S3: running']);
    const [inDisk] = await statesIn(disk);
    const inS3 = await statesIn(s3);
    expect(inS3).toHaveLength(1);
    expect(inS3[0]!.original).toBe(inDisk!.id);
    expect(kit.pairs.get(nextcloud.id, s3.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inS3[0]!.id });
    expect(kit.runs.get(id)!.steps.filter((step) => step.code === 'copy_done')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'Lokale Platte', targetName: 'S3' } },
    ]);
    expectNoKey(kit, id);
    expect(JSON.stringify(kit.runs.get(id))).not.toContain(SECRET);
    await expectNothingLeftStopped(fake, kit.units);
  });

  it('a container with only S3 is stopped for S3', async () => {
    const s3 = await addS3(kit, 'S3', await serve(kit, 'ub-test-a'));
    nextcloud = kit.items.update(nextcloud.id, { enabled: true, targetIds: [s3.id] });

    const { result, id } = await run();
    expect(result).toBe('ok');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(seen).toEqual(['backup S3: exited']);
    const inS3 = await statesIn(s3);
    expect(inS3).toHaveLength(1);
    expect(inS3[0]!.original).toBeUndefined();
    expect(kit.pairs.get(nextcloud.id, s3.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inS3[0]!.id });
    expectNoKey(kit, id);
    await expectNothingLeftStopped(fake, kit.units);
  });

  it('a refused key of the source at the start: s3_access_refused and source_unreachable, no copy started', async () => {
    const servedA = await serve(kit, 'ub-test-a');
    const a = await addS3(kit, 'S3 A', servedA);
    const b = await addS3(kit, 'S3 B', await serve(kit, 'ub-test-b'));
    expect(b.chunkerFrom).toBe(a.id);
    nextcloud = kit.items.update(nextcloud.id, { enabled: true, targetIds: [a.id, b.id] });
    // The provider of A no longer takes its key (a key deleted there, say).
    kit.targetSecrets.write(a.id, 's3.json', JSON.stringify({ accessKeyId: servedA.accessKeyId, secretAccessKey: `ub-test-${'0'.repeat(32)}` }));

    const started = performance.now();
    const { id } = await run();
    expect(performance.now() - started).toBeLessThan(60_000);
    const steps = kit.runs.get(id)!.steps;
    expect(steps.filter((step) => step.code === 's3_access_refused')).toMatchObject([
      { level: 'error', data: { targetName: 'S3 A', targetKind: 's3' }, detail: null },
    ]);
    expect(steps.filter((step) => (step.data as { reason?: string } | null)?.reason === 'source_unreachable')).toMatchObject([
      { itemName: 'nextcloud', data: { sourceName: 'S3 A', targetName: 'S3 B' } },
    ]);
    expect(kit.client.copy).not.toHaveBeenCalled();
    expect(await statesIn(b)).toEqual([]);
    expectNoKey(kit, id);
    await expectNothingLeftStopped(fake, kit.units);
  });
});

describe('runBackup with S3: a VM', { timeout: 120_000 }, () => {
  const UUID = '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a';
  const NAME = 'Windows 11';
  let kit: Kit;
  let fake: FakeVm;
  let vms: VmStore;
  let windows: Item;
  let seen: string[];
  const calls = (op: string): string[] => fake.calls.filter((call) => call.startsWith(`${op} `));
  const statesIn = (target: Target): Promise<SnapshotInfo[]> => kit.client.snapshots(kit.service.access(target), ['kind-vm', `item-${windows.id}`]);

  beforeEach(() => {
    kit = makeKit('ub-runner-s3-vm-int-');
    const disk = path.join(kit.dataRoot, 'cache', 'domains', NAME, 'vdisk1.img');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    // 1 MiB of random bytes as hex: 2 MiB that do not compress.
    fs.writeFileSync(disk, crypto.randomBytes(MIB).toString('hex'));
    const serverRoot = path.join(kit.tmp, 'server');
    fs.mkdirSync(serverRoot);
    vms = new VmStore(kit.db, kit.items, new AreaStore(kit.db), kit.settings);
    const xml = `<domain type='kvm'><name>${NAME}</name><uuid>${UUID}</uuid><os><type arch='x86_64' machine='pc-q35-7.2'>hvm</type></os>`
      + `<devices><disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='${disk.replaceAll('\\', '/')}'/>`
      + `<target dev='hdc' bus='virtio'/></disk><graphics type='vnc' port='-1' autoport='yes' passwd='${SECRET}'/></devices></domain>`;
    fake = new FakeVm({ vms: [{ uuid: UUID, name: NAME, state: 'running', xml }], serverRoot, requireListed: kit.units });
    windows = vms.ensureItem(UUID, NAME);
    seen = [];
    const realBackup = kit.client.backup.bind(kit.client);
    vi.spyOn(kit.client, 'backup').mockImplementation(async (repo, request, ...rest) => {
      seen.push(`backup ${nameOf(kit, repo.location)}: ${fake.vm(UUID).state}`);
      return realBackup(repo, request, ...rest);
    });
    const realCopy = kit.client.copy.bind(kit.client);
    vi.spyOn(kit.client, 'copy').mockImplementation(async (dest, source, ...rest) => {
      seen.push(`copy ${nameOf(kit, source.location)}>${nameOf(kit, dest.location)}: ${fake.vm(UUID).state}`);
      return realCopy(dest, source, ...rest);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    await closeKit(kit);
    expect(hangingFileCalls()).toBe(0);
  }, 30_000);

  it('a VM with two S3 targets is shut down once and the second gets a copy', async () => {
    const a = await addS3(kit, 'S3 A', await serve(kit, 'ub-test-a'));
    const b = await addS3(kit, 'S3 B', await serve(kit, 'ub-test-b'));
    expect(b.chunkerFrom).toBe(a.id);
    windows = kit.items.update(windows.id, { enabled: true, targetIds: [a.id, b.id] });
    const deps: RunnerDeps = {
      items: kit.items, targets: kit.targets, pairs: kit.pairs, runs: kit.runs, targetService: kit.service, restic: kit.client,
      serverName: HOST, configDir: kit.configDir, sharesRoot: path.join(kit.dataRoot, 'user'), events: new RunEvents(),
      log: (line) => void kit.lines.push(line),
      vm: {
        engine: fake, stoppedUnits: kit.units, vms, dataRoot: kit.dataRoot, metaRoot: path.join(kit.tmp, 'shm'), checkTmpfs: false,
        limits: VM_LIMITS, sleep: async () => {}, log: (line) => void kit.lines.push(line),
      },
    };
    const scope = { kind: 'item', itemId: windows.id } as const;
    const id = kit.runs.add('manual', scope);
    const result = await runBackup(deps, id, { scope, trigger: 'manual' }, new AbortController().signal);

    expect(result).toBe('ok');
    expect(seen).toEqual(['backup S3 A: shut off', 'copy S3 A>S3 B: running']);
    // The source over rclone's s3 with its own key (SD3), the destination directly.
    const [dest, source] = vi.mocked(kit.client.copy).mock.calls[0]!;
    expect(source.location).toBe('rclone:quelle:ub-test-a/unraid-backup');
    expect(dest).toEqual(kit.service.access(b));
    expect(calls('shutdown')).toEqual([`shutdown ${UUID}`]);
    expect(calls('start')).toEqual([`start ${UUID}`]);
    expect(fake.vm(UUID).state).toBe('running');
    const [inA] = await statesIn(a);
    const inB = await statesIn(b);
    expect(inB).toHaveLength(1);
    expect(inB[0]!.original).toBe(inA!.id);
    expect(kit.pairs.get(windows.id, b.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: inB[0]!.id });
    expect(kit.runs.get(id)!.steps.filter((step) => step.code === 'copy_done')).toMatchObject([
      { itemName: NAME, data: { sourceName: 'S3 A', targetName: 'S3 B' } },
    ]);
    // The file of [quelle] is gone.
    expect(fs.readdirSync(path.join(kit.configDir, 'secrets', 'tmp'))).toEqual([]);
    expectNoKey(kit, id);
    expectNoVmLeftOff(fake, kit.units);
  });
});
