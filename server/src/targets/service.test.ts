import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ServerEvent } from '../api-types.ts';
import { fileCall, hangingFileCalls } from '../fs/bounded.ts';
import * as dirents from '../fs/dirents.ts';
import { SKIP_MARKER } from '../fs/paths.ts';
import { FILE_ACCESS_MS, HANGING_FILE_CALLS_MAX, testLimits, TimeLimitError, uniformLimits, type Limits, type TargetCall } from '../limits.ts';
import { RcloneClient, RcloneError, type RemoteEntry } from '../rclone/client.ts';
import { parseConfig, REMOTE, renderConfig } from '../rclone/config.ts';
import { TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { ResticClient, ResticError, type RepoAccess } from '../restic/client.ts';
import { DestinationError, restoreDestination } from '../restore/destination.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { writePrivateFile } from '../store/private-files.ts';
import { TargetStore, type RemoteSettings, type Target } from '../store/targets.ts';
import { rcloneOptions, type RemoteTargetInput } from './remote.ts';
import { reachReasonOf } from '../status/reasons.ts';
import { nasHandler } from './kinds/nas.ts';
import { checkOutcomeOf, TargetError, TargetService, type GoogleSignedIn, type SignedIn, type TargetServiceDeps } from './service.ts';
import { withToken } from './two-targets.ts';

// The shared rule of a parent folder, seen through: every call goes on to the real one.
vi.mock('../restore/destination.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../restore/destination.ts')>();
  return { ...real, restoreDestination: vi.fn(real.restoreDestination) };
});

// The time limits of the service, with restic stood in for and single file calls held; the targets over the internet
// with rclone, restic and ssh-keyscan stood in for.

const REPO_ID = 'a'.repeat(64);
const OBSCURED = 'VERSCHLEIERT-pw-1';
const HOST_KEYS = 'u123456.your-storagebox.de ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA\n';
const BOX: RemoteTargetInput = {
  kind: 'storagebox', name: 'Storage Box', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456',
  path: 'unraid-backup', auth: 'key', password: 'pw-geheim-1', uploadLimitMbit: 20,
};
const LIMITS_50: Limits = testLimits({ of: () => 50, fileAccessMs: 5_000 });

let tmp: string;
let dataRoot: string;
let configDir: string;
let place: string;
let db: DatabaseSync;
let targets: TargetStore;
let secrets: SecretStore;
let target: Target;
let restic: {
  init: Mock<ResticClient['init']>;
  repositoryId: Mock<ResticClient['repositoryId']>;
  addKey: Mock<ResticClient['addKey']>;
};
let rclone: {
  obscure: Mock<RcloneClient['obscure']>;
  lsjson: Mock<RcloneClient['lsjson']>;
  cat: Mock<RcloneClient['cat']>;
  rcat: Mock<RcloneClient['rcat']>;
  mkdir: Mock<RcloneClient['mkdir']>;
  about: Mock<RcloneClient['about']>;
  programPath: Mock<RcloneClient['programPath']>;
};
let targetSecrets: TargetSecrets;
let scanHostKeys: Mock<TargetServiceDeps['scanHostKeys']>;
/** Every held file call; afterEach lets them all go on. */
let releases: (() => void)[];

function serviceWith(opts: Partial<TargetServiceDeps> = {}): TargetService {
  return new TargetService({
    targets, secrets, restic: restic as unknown as ResticClient, dataRoot, configDir,
    rclone: rclone as unknown as RcloneClient, targetSecrets, scanHostKeys, ...opts,
  });
}

/**
 * Holds every call of `fsp[name]` for `held` until the test (or afterEach) releases it; then that call and every
 * later one goes on to the real function. Other paths go through at once.
 */
function holdFile<K extends 'stat' | 'statfs' | 'readdir' | 'realpath'>(name: K, held: string): { release: () => void } {
  // The entries of a folder are read through readDirents (fs/dirents.ts), everything else through fsp.
  type Call = (...args: unknown[]) => Promise<unknown>;
  const real = name === 'readdir' ? (dirents.readDirents as Call) : (fsp[name] as Call).bind(fsp);
  const spy = name === 'readdir' ? vi.spyOn(dirents, 'readDirents') : vi.spyOn(fsp, name);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  (spy as unknown as { mockImplementation(f: Call): void }).mockImplementation(async (...args) => {
    if (args[0] === held) await gate;
    return real(...args);
  });
  return { release };
}

/** A restic call that rejects with `timed_out` once its signal aborts, as the client does at a limit. */
function timesOut(command: string) {
  return (...args: unknown[]): Promise<never> => {
    const signal = args.find((a): a is AbortSignal => a instanceof AbortSignal);
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new ResticError(command, 'timed_out', null, '', 50)), { once: true });
    });
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-target-limits-'));
  dataRoot = path.join(tmp, 'mnt');
  configDir = path.join(dataRoot, 'user', 'appdata', 'app');
  place = path.join(dataRoot, 'disk1', 'backup');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(place, { recursive: true });
  db = openDatabase(configDir);
  targets = new TargetStore(db);
  secrets = new SecretStore(configDir);
  secrets.emergencyKey();
  secrets.setBackupPassword('mein-backup-passwort');
  restic = {
    init: vi.fn<ResticClient['init']>().mockResolvedValue('b'.repeat(64)),
    repositoryId: vi.fn<ResticClient['repositoryId']>().mockResolvedValue(REPO_ID),
    addKey: vi.fn<ResticClient['addKey']>().mockResolvedValue(undefined),
  };
  rclone = {
    obscure: vi.fn<RcloneClient['obscure']>().mockResolvedValue(OBSCURED),
    lsjson: vi.fn<RcloneClient['lsjson']>().mockResolvedValue(null),
    cat: vi.fn<RcloneClient['cat']>().mockResolvedValue(null),
    rcat: vi.fn<RcloneClient['rcat']>().mockResolvedValue(undefined),
    mkdir: vi.fn<RcloneClient['mkdir']>().mockResolvedValue(undefined),
    about: vi.fn<RcloneClient['about']>().mockResolvedValue({ totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 }),
    programPath: vi.fn<RcloneClient['programPath']>().mockReturnValue('/usr/local/bin/rclone'),
  };
  targetSecrets = new TargetSecrets(configDir);
  scanHostKeys = vi.fn<TargetServiceDeps['scanHostKeys']>().mockResolvedValue(HOST_KEYS);
  releases = [];
});

afterEach(async () => {
  try {
    for (const release of releases) release();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    // Lets the released calls end before their files go.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  expect(hangingFileCalls()).toBe(0);
});

describe('check', () => {
  beforeEach(() => {
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
  });

  it('answers within its limit when restic does not answer', async () => {
    let given: AbortSignal | undefined;
    restic.repositoryId.mockImplementation((_repo, signal) => { given = signal; return new Promise(() => {}); });
    const service = serviceWith({ limits: testLimits({ of: () => 50, fileAccessMs: 5_000 }) });
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    expect(given?.aborted).toBe(true);
  });

  it('answers within its limit when the folder does not answer', async () => {
    holdFile('stat', place);
    const service = serviceWith({ limits: LIMITS_50 });
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    expect(restic.repositoryId).not.toHaveBeenCalled();
  });

  it('counts a target whose free space does not answer as timed out', async () => {
    holdFile('statfs', place);
    const service = serviceWith({ limits: LIMITS_50 });
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    expect(restic.repositoryId).toHaveBeenCalledTimes(1);
  });

  it("ends at once, without timedOutAfterMs, when the caller's signal aborts", async () => {
    restic.repositoryId.mockImplementation(() => new Promise(() => {}));
    const service = serviceWith({ limits: uniformLimits(10_000) });
    const controller = new AbortController();
    const result = service.check(target.id, controller.signal);
    await vi.waitFor(() => expect(restic.repositoryId).toHaveBeenCalled());
    const aborted = performance.now();
    controller.abort();
    expect(await result).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(performance.now() - aborted).toBeLessThan(100);
  });

  it('still checks while HANGING_FILE_CALLS_MAX file accesses hang', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const held = Array.from({ length: HANGING_FILE_CALLS_MAX }, () => Promise.withResolvers<void>());
    for (const access of held) {
      releases.push(() => access.resolve());
      void fileCall(() => access.promise);
    }
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);

    expect(await serviceWith({ limits: LIMITS_50 }).check(target.id)).toMatchObject({ reachable: true });

    for (const access of held) access.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(hangingFileCalls()).toBe(0);
  });

  it('check adds a pending emergency key once the target is reachable and clears pending', async () => {
    const keyFile = secrets.emergencyKeyFile();
    // The key does not open the target yet; the backup password does.
    restic.repositoryId.mockImplementation(async (repo) => {
      if (repo.passwordFile === keyFile) throw new ResticError('cat config', 'wrong_password', 12, '');
      return REPO_ID;
    });
    targets.setEmergencyKeyPending(target.id, true);
    // Not reachable: nothing is added, the mark stays.
    const stat = vi.spyOn(fsp, 'stat').mockRejectedValueOnce(Object.assign(new Error('weg'), { code: 'ENOENT' }));
    expect(await serviceWith().check(target.id)).toMatchObject({ reachable: false });
    expect(restic.addKey).not.toHaveBeenCalled();
    expect(targets.get(target.id)!.emergencyKeyPending).toBe(true);
    stat.mockRestore();

    // Reachable: the key goes in with the backup password, the mark is cleared, and the answer says so once.
    const health = await serviceWith().check(target.id);
    expect(health).toMatchObject({ reachable: true, keyAdded: true });
    expect(restic.addKey).toHaveBeenCalledTimes(1);
    expect(restic.addKey.mock.calls[0]![0]).toMatchObject({ location: place, passwordFile: secrets.backupPasswordFile() });
    expect(restic.addKey.mock.calls[0]![1]).toBe(keyFile);
    expect(targets.get(target.id)!.emergencyKeyPending).toBe(false);
    const again = await serviceWith().check(target.id);
    expect(again.keyAdded).toBeUndefined();
    expect(restic.addKey).toHaveBeenCalledTimes(1);

    // A key add that fails leaves the mark for the next check, and the check answers as it found the target.
    targets.setEmergencyKeyPending(target.id, true);
    restic.addKey.mockRejectedValueOnce(new ResticError('key add', 'other', 1, 'Fehler'));
    const failed = await serviceWith().check(target.id);
    expect(failed).toMatchObject({ reachable: true });
    expect(failed.keyAdded).toBeUndefined();
    expect(targets.get(target.id)!.emergencyKeyPending).toBe(true);
  });

  it("takes the check's limit for its kind", async () => {
    const of = vi.fn(() => 50);
    await serviceWith({ limits: testLimits({ of, fileAccessMs: 5_000 }) }).check(target.id);
    expect(of).toHaveBeenCalledWith('check', 'local');
  });

  it("takes the limit of a run's check when asked for it, and names it when it strikes", async () => {
    restic.repositoryId.mockImplementation(() => new Promise(() => {}));
    const of = vi.fn((call: TargetCall) => (call === 'runCheck' ? 30 : 60_000));
    const service = serviceWith({ limits: testLimits({ of, fileAccessMs: 5_000 }) });
    expect(await service.check(target.id, undefined, { limit: 'runCheck' }))
      .toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 30 });
    expect(of).toHaveBeenCalledWith('runCheck', 'local');
    expect(of).not.toHaveBeenCalledWith('check', 'local');
  });
});

describe('checkShared', () => {
  beforeEach(() => {
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
  });

  /** How often `fsp.stat` was asked for the target's folder. */
  const statsOfPlace = (): number => vi.mocked(fsp.stat).mock.calls.filter((args) => args[0] === place).length;

  it('gives requests that come while a check is out the same check, and starts a new one once it has settled', async () => {
    const held = holdFile('stat', place);
    const service = serviceWith({ limits: uniformLimits(10_000) });
    const first = service.checkShared(target.id);
    const second = service.checkShared(target.id);
    expect(second).toBe(first);
    await vi.waitFor(() => expect(statsOfPlace()).toBe(1));
    held.release();
    expect(await first).toMatchObject({ reachable: true });
    expect(await second).toMatchObject({ reachable: true });
    expect(statsOfPlace()).toBe(1);
    expect(restic.repositoryId).toHaveBeenCalledTimes(1);

    const third = service.checkShared(target.id);
    expect(third).not.toBe(first);
    expect(await third).toMatchObject({ reachable: true });
    expect(statsOfPlace()).toBe(2);
    expect(restic.repositoryId).toHaveBeenCalledTimes(2);
  });

  it('starts a new check after one that ran out of time', async () => {
    // The limit of 50 ms is fake time: the first check ends when the test says so, and the second, which does real
    // file work, has no real limit to strike on a loaded machine.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hung = Promise.withResolvers<void>();
    restic.repositoryId.mockImplementationOnce(() => {
      hung.resolve();
      return new Promise(() => {});
    });
    const service = serviceWith({ limits: LIMITS_50 });
    const first = service.checkShared(target.id);
    // Its limit strikes only once the check hangs at restic, after the real file access before it.
    await hung.promise;
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    const next = service.checkShared(target.id);
    expect(next).not.toBe(first);
    expect(await next).toMatchObject({ reachable: true });
    expect(restic.repositoryId).toHaveBeenCalledTimes(2);
  });

  it('rejects for an unknown target, and does not keep the rejection', async () => {
    const service = serviceWith({ limits: LIMITS_50 });
    const first = service.checkShared('gibt-es-nicht');
    await expect(first).rejects.toMatchObject({ code: 'not_found' });
    const again = service.checkShared('gibt-es-nicht');
    expect(again).not.toBe(first);
    await expect(again).rejects.toMatchObject({ code: 'not_found' });
  });

  it('keeps no shared check for a target removed while its check is out', async () => {
    const held = holdFile('stat', place);
    const service = serviceWith({ limits: uniformLimits(10_000) });
    const out = service.checkShared(target.id);
    await vi.waitFor(() => expect(statsOfPlace()).toBe(1));
    service.remove(target.id);
    await expect(service.checkShared(target.id)).rejects.toMatchObject({ code: 'not_found' });
    held.release();
    await out;
  });

  it('answers not reachable at once, without touching the target, while HANGING_FILE_CALLS_MAX file accesses hang', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const held = Array.from({ length: HANGING_FILE_CALLS_MAX }, () => Promise.withResolvers<void>());
    for (const access of held) {
      releases.push(() => access.resolve());
      void fileCall(() => access.promise);
    }
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
    const stat = vi.spyOn(fsp, 'stat');
    const service = serviceWith({ limits: LIMITS_50 });

    expect(await service.checkShared(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    expect(stat).not.toHaveBeenCalled();
    expect(restic.repositoryId).not.toHaveBeenCalled();
    // The refusal says nothing of the target: the check is not noted (no step towards target_unreachable).
    expect(targets.get(target.id)).toMatchObject({ lastCheckAt: null, unreachableChecks: 0, unreachableSince: null, reachProblem: null });
    // The check of a run, in the same state, is not held back.
    expect(await service.check(target.id)).toMatchObject({ reachable: true });

    for (const access of held) access.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(hangingFileCalls()).toBe(0);
  });
});

describe('remove', () => {
  it('keeps a target that only a container ticks', () => {
    const ticked = targets.add({ name: 'A', kind: 'local', location: place, repoId: 'f'.repeat(64) });
    const containers = new ContainerStore(db);
    const item = containers.ensureItem('nextcloud');
    db.prepare('update items set target_ids = ? where id = ?').run(JSON.stringify([ticked.id]), item.id);
    const service = serviceWith();
    expect(() => service.remove(ticked.id)).toThrow(expect.objectContaining({ code: 'target_in_use' }));
    expect(targets.get(ticked.id)).not.toBeNull();
    db.prepare('update items set target_ids = ? where id = ?').run('[]', item.id);
    service.remove(ticked.id);
    expect(targets.get(ticked.id)).toBeNull();
  });
});

describe('addLocal', () => {
  it('stores nothing when restic does not answer while setting up, and the next set-up is not held up', async () => {
    restic.init.mockImplementationOnce(timesOut('init'));
    const service = serviceWith({ limits: LIMITS_50 });
    await expect(service.addLocal('Lokale Platte', place)).rejects.toMatchObject({ name: 'ResticError', kind: 'timed_out' });
    expect(targets.list()).toEqual([]);

    const second = path.join(dataRoot, 'disk2', 'backup');
    fs.mkdirSync(second, { recursive: true });
    await expect(service.addLocal('Zweite Platte', second)).resolves.toMatchObject({ name: 'Zweite Platte', location: second });
    expect(targets.list()).toHaveLength(1);
  });

  it('takes a target whose id did not come in time as timed out, not as not empty', async () => {
    fs.writeFileSync(path.join(place, 'config'), 'x');
    fs.mkdirSync(path.join(place, 'keys'));
    restic.repositoryId.mockImplementation(timesOut('cat config'));
    const err = await serviceWith({ limits: LIMITS_50 }).addLocal('Lokale Platte', place).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResticError);
    expect(err).toMatchObject({ kind: 'timed_out' });
    expect(err).not.toBeInstanceOf(TargetError);
    expect(targets.list()).toEqual([]);
  });

  it('refuses a set-up whose folder does not answer', async () => {
    holdFile('readdir', place);
    await expect(serviceWith({ limits: uniformLimits(50) }).addLocal('Lokale Platte', place)).rejects.toBeInstanceOf(TimeLimitError);
    expect(restic.init).not.toHaveBeenCalled();
    expect(targets.list()).toEqual([]);
  });

  // Every restic call hashes a password for about a second: the set-up has opened the target already, so the
  // answer must not wait for restic to open it again.
  it('knows a new target as reachable with its space, without restic opening it again', async () => {
    const service = serviceWith();
    const made = await service.addLocal('Lokale Platte', place);
    expect(restic.init).toHaveBeenCalledTimes(1);
    expect(restic.addKey).toHaveBeenCalledTimes(1);
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(service.knownHealth(made.id)).toMatchObject({
      health: { reachable: true, freeBytes: expect.any(Number), totalBytes: expect.any(Number) },
    });
    // The store holds it too: a service started later (a restart) knows the target as checked.
    expect(serviceWith().knownHealth(made.id)).toMatchObject({ health: { reachable: true } });
  });

  it('knows a target it takes over as reachable too, after the one reading that told its id', async () => {
    fs.writeFileSync(path.join(place, 'config'), 'x');
    fs.mkdirSync(path.join(place, 'keys'));
    const service = serviceWith();
    const made = await service.addLocal('Lokale Platte', place);
    // Once with the backup password (the id), once with the emergency key (whether it opens the target already).
    expect(restic.repositoryId).toHaveBeenCalledTimes(2);
    expect(service.knownHealth(made.id)).toMatchObject({ health: { reachable: true } });
  });

  it('knows a new target as reachable without its space when the disk does not tell it', async () => {
    const real = fsp.statfs.bind(fsp);
    vi.spyOn(fsp, 'statfs').mockImplementation(async (...args: Parameters<typeof fsp.statfs>) => {
      if (args[0] === place) throw new Error('statfs');
      return real(...args);
    });
    const service = serviceWith();
    const made = await service.addLocal('Lokale Platte', place);
    expect(service.knownHealth(made.id)).toMatchObject({ health: { reachable: true, freeBytes: null, totalBytes: null } });
  });

  it('writes one line to the log that says how long each step of making a new target took', async () => {
    const lines: string[] = [];
    await serviceWith({ log: (line) => lines.push(line) }).addLocal('Lokale Platte', place);
    const timing = lines.filter((line) => line.startsWith('Ziel anlegen'));
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatch(
      /^Ziel anlegen \(lokal\): fertig nach \d+,\d s \(Ordner prüfen \d+,\d s, Vorlage \d+,\d s, einrichten \d+,\d s, Notfallschlüssel \d+,\d s, Abschluss \d+,\d s\)$/,
    );
    // The log is handed on when something is wrong: neither the place nor the name stands in the line.
    expect(timing[0]).not.toContain(place);
    expect(timing[0]).not.toContain('Lokale Platte');
  });

  it('says in the log how far making a target came when a step fails, without the step that never began', async () => {
    restic.addKey.mockRejectedValueOnce(new Error('addKey'));
    const lines: string[] = [];
    await expect(serviceWith({ log: (line) => lines.push(line) }).addLocal('Lokale Platte', place)).rejects.toThrow('addKey');
    const timing = lines.filter((line) => line.startsWith('Ziel anlegen'));
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatch(
      /^Ziel anlegen \(lokal\): abgebrochen nach \d+,\d s \(Ordner prüfen \d+,\d s, Vorlage \d+,\d s, einrichten \d+,\d s, Notfallschlüssel \d+,\d s\)$/,
    );
  });

  it('writes no timing line when the request is refused before the folder is touched', async () => {
    const lines: string[] = [];
    const service = serviceWith({ log: (line) => lines.push(line) });
    await expect(service.addLocal('', place)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(lines.filter((line) => line.startsWith('Ziel anlegen'))).toEqual([]);
  });
});

describe('makeFolder', () => {
  it('does not make the folder when its checks did not answer in time', async () => {
    const { release } = holdFile('realpath', place);
    const mkdir = vi.spyOn(fsp, 'mkdir');
    // The last step of the checks: once it is asked, the checks have run to their end.
    const fileSystemType = vi.fn(async () => 0xef53);
    const service = serviceWith({ limits: uniformLimits(50), fileSystemType });

    await expect(service.makeFolder(place, 'Neu')).rejects.toBeInstanceOf(TimeLimitError);
    release();
    await vi.waitFor(() => expect(fileSystemType).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mkdir).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(place, 'Neu'))).toBe(false);
  });

  it('makeFolder refuses by the shared rule', async () => {
    const shared = vi.mocked(restoreDestination);
    const marked = path.join(dataRoot, 'disk2', 'markiert');
    fs.mkdirSync(marked, { recursive: true });
    fs.writeFileSync(path.join(marked, SKIP_MARKER), 'x');
    const tmpfs = async (): Promise<number> => 0x01021994;
    const cases: { code: string; parent: string; fileSystemType?: () => Promise<number> }[] = [
      { code: 'folder_not_here', parent: path.join(dataRoot, 'disk1') },
      { code: 'folder_in_target', parent: marked },
      { code: 'path_not_found', parent: path.join(dataRoot, 'disk1', 'fehlt') },
      { code: 'path_not_allowed', parent: tmp },
      { code: 'target_not_on_disk', parent: place, fileSystemType: tmpfs },
    ];
    for (const { code, parent, fileSystemType } of cases) {
      shared.mockClear();
      const direct = await restoreDestination(dataRoot, parent, { fileSystemType }).catch((e: unknown) => e);
      expect(direct).toBeInstanceOf(DestinationError);
      expect(direct).toMatchObject({ code });

      shared.mockClear();
      const err = await serviceWith({ fileSystemType }).makeFolder(parent, 'Neu').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code });
      expect(shared).toHaveBeenCalledTimes(1);
      expect(shared).toHaveBeenCalledWith(dataRoot, parent, { fileSystemType });
      expect(fs.existsSync(path.join(parent, 'Neu'))).toBe(false);
    }
    // And a parent that passes gets its folder.
    shared.mockClear();
    expect(await serviceWith().makeFolder(place, 'Neu')).toEqual({ name: 'Neu', path: path.join(place, 'Neu') });
    expect(shared).toHaveBeenCalledTimes(1);
  });
});

/** The settings a target over the internet keeps in the database. */
const settingsOf = (input: RemoteTargetInput): RemoteSettings => ({
  host: input.host, port: input.port, user: input.user, path: input.path, auth: input.auth,
});

/** A repository id of its own, 64 hex characters. */
const newRepoId = (): string => `${randomUUID().replaceAll('-', '')}${'0'.repeat(32)}`;

const PASSWORD_CONF = '[ziel]\ntype = sftp\nhost = h.de\nuser = u\nport = 23\npass = x\nknown_hosts_file = k\n';

/** A target over the internet as addRemote leaves it, made without calling anything. */
function remoteTarget(
  name: string,
  over: { repoId?: string; conf?: string; uploadLimitMbit?: number | null; store?: TargetStore; path?: string } = {},
): Target {
  const id = randomUUID();
  const t = (over.store ?? targets).add({
    id, name, kind: 'storagebox', repoId: over.repoId ?? newRepoId(),
    settings: { ...settingsOf(BOX), path: over.path ?? BOX.path },
    uploadLimitMbit: over.uploadLimitMbit === undefined ? 20 : over.uploadLimitMbit,
  });
  targetSecrets.write(id, 'rclone.conf', over.conf ?? PASSWORD_CONF);
  return t;
}

/** Folders under secrets/targets or secrets/tmp: what the app left on disk. */
const leftIn = (sub: 'targets' | 'tmp'): string[] => {
  const dir = path.join(configDir, 'secrets', sub);
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

/** The config file rclone was given for `remotePath` the first time. */
function configFor(mock: Mock<RcloneClient['lsjson']>, remotePath: string): string {
  const call = mock.mock.calls.find((args) => args[1] === remotePath);
  if (call === undefined) throw new Error(`no call for ${remotePath}`);
  return call[0];
}

/** The text rclone 1.76.0 gave in CI when the server dropped a connection during the handshake. */
const HANDSHAKE_DROPPED = "couldn't connect SSH: ssh: handshake failed: EOF";

describe('access', () => {
  it('gives restic rclone only by options and RCLONE_CONFIG', () => {
    const limited = remoteTarget('Storage Box');
    const service = serviceWith();
    expect(service.access(limited)).toEqual({
      location: 'rclone:ziel:unraid-backup',
      passwordFile: secrets.backupPasswordFile(),
      env: { RCLONE_CONFIG: targetSecrets.file(limited.id, 'rclone.conf'), RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') },
      options: ['rclone.program=/usr/local/bin/rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'],
      limitUploadKib: 2441,
    });
    const free = remoteTarget('Ohne Grenze', { uploadLimitMbit: null });
    expect(service.access(free)).not.toHaveProperty('limitUploadKib');
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    expect(service.access(local)).toEqual({ location: place, passwordFile: secrets.backupPasswordFile() });
  });

  it('refuses an rclone whose path has a space, naming the setting', () => {
    rclone.programPath.mockReturnValue('C:/Program Files/rclone/rclone.exe');
    const t = remoteTarget('Storage Box');
    expect(() => serviceWith().access(t)).toThrow(
      expect.objectContaining({ name: 'TypeError', message: expect.stringContaining('rclone.program') }),
    );
  });
});

describe('addRemote', () => {
  interface Started { args: string[]; env: Record<string, string> }
  interface Answer { code: number; stdout?: string; stderr?: string }

  /** A program that `answer` plays: every start recorded, stdin read to its end first. */
  function fakeSpawn(started: Started[], answer: (args: string[], input: string) => Answer): typeof spawn {
    return ((_binary: string, args: string[], opts: { env: Record<string, string>; stdio: unknown[] }) => {
      started.push({ args, env: opts.env });
      const child = Object.assign(new EventEmitter(), {
        pid: 4242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      });
      const chunks: Buffer[] = [];
      child.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
      const finish = (): void => {
        const end = answer(args, Buffer.concat(chunks).toString('utf8'));
        child.stdout.end(end.stdout ?? '');
        child.stderr.end(end.stderr ?? '');
        setTimeout(() => child.emit('close', end.code, null), 5);
      };
      if (opts.stdio[0] === 'pipe') child.stdin.on('finish', finish);
      else process.nextTick(finish);
      return child;
    }) as unknown as typeof spawn;
  }

  it('keeps every secret out of the database, the log, the arguments and the error', async () => {
    const started: Started[] = [];
    const lines: string[] = [];
    let failing = false;
    const realRclone = new RcloneClient({
      binary: '/usr/local/bin/rclone', cacheDir: path.join(configDir, 'cache', 'rclone'), log: (line) => lines.push(line),
      spawnProcess: fakeSpawn(started, (args, input) => {
        switch (args[0]) {
          case 'obscure':
            // The real rclone takes the secret from stdin.
            return input === BOX.password ? { code: 0, stdout: `${OBSCURED}\n` } : { code: 1 };
          case 'lsjson':
            // A failure that quotes the config file, password and all.
            if (failing) return { code: 1, stderr: `Failed to create file system: pass = ${OBSCURED} (${BOX.password})\n` };
            return { code: 3, stderr: 'directory not found\n' };
          case 'cat':
            return { code: 3, stderr: 'object not found\n' };
          case 'about':
            return { code: 0, stdout: '{"total":1000,"free":500}' };
          default:
            return { code: 0 };
        }
      }),
    });
    const realRestic = new ResticClient({
      binary: '/usr/local/bin/restic', cacheDir: path.join(configDir, 'cache'), log: (line) => lines.push(line),
      spawnProcess: fakeSpawn(started, (args) => {
        const command = args.find((arg) => !arg.startsWith('--'));
        if (command === 'init') {
          return { code: 0, stdout: `${JSON.stringify({ message_type: 'initialized', id: 'c'.repeat(64), repository: 'x' })}\n` };
        }
        return { code: 0 };
      }),
    });
    const service = serviceWith({ rclone: realRclone, restic: realRestic });

    const { target, keyFallback } = await service.addRemote(BOX);
    expect(keyFallback).toBe(false);
    expect(target).toMatchObject({ kind: 'storagebox', location: `storagebox:${target.id}`, settings: settingsOf(BOX), uploadLimitMbit: 20 });

    failing = true;
    const err = await service.addRemote({ ...BOX, name: 'Zweite Box' }).catch((e: unknown) => e);
    // Not one of the answers of the set-up: thrown on, without rclone's text.
    expect(err).toBeInstanceOf(RcloneError);
    expect(err).toMatchObject({ kind: 'other', detail: '' });

    const rows = JSON.stringify(db.prepare('select * from targets').all());
    const args = JSON.stringify(started.map((s) => s.args));
    const envs = JSON.stringify(started.map((s) => s.env));
    const keyscan = JSON.stringify(scanHostKeys.mock.calls);
    for (const secret of [BOX.password, OBSCURED]) {
      expect(rows).not.toContain(secret);
      expect(lines.join('\n')).not.toContain(secret);
      expect(args).not.toContain(secret);
      expect(envs).not.toContain(secret);
      expect(keyscan).not.toContain(secret);
      expect(JSON.stringify(err)).not.toContain(secret);
      expect((err as Error).message).not.toContain(secret);
    }
    // It went into the config file of the target only, obscured.
    expect(targetSecrets.read(target.id, 'rclone.conf')).not.toContain(BOX.password);
    expect(started.length).toBeGreaterThan(5);
    expect(leftIn('targets')).toEqual([target.id]);
  });

  it('deposits a key, keeps the other keys, and logs in with the key alone', async () => {
    rclone.cat.mockResolvedValue('ssh-rsa AAAAB3 jemand\n');
    const { target, keyFallback } = await serviceWith().addRemote(BOX);
    expect(keyFallback).toBe(false);
    expect(target.settings).toEqual(settingsOf(BOX));
    const publicLine = targetSecrets.read(target.id, 'ssh-key.pub')!.trim();
    expect(publicLine).toMatch(/^ssh-ed25519 \S+ unraid-backup$/);
    expect(serviceWith().publicKey(target.id)).toBe(publicLine);
    expect(rclone.mkdir).toHaveBeenCalledWith(expect.any(String), '.ssh', expect.any(AbortSignal));
    expect(rclone.rcat).toHaveBeenCalledWith(
      expect.any(String), '.ssh/authorized_keys', `ssh-rsa AAAAB3 jemand\n${publicLine}\n`, expect.any(AbortSignal),
    );
    expect(targetSecrets.read(target.id, 'known_hosts')).toBe(HOST_KEYS);
    expect(scanHostKeys).toHaveBeenCalledWith(BOX.host, BOX.port, expect.any(AbortSignal));

    // The last listing of the folder was with the key alone, and that is the file the target keeps.
    const conf = parseConfig(targetSecrets.read(target.id, 'rclone.conf')!).ziel!;
    expect(conf).toMatchObject({
      type: 'sftp', host: BOX.host, user: BOX.user, port: '23',
      key_file: targetSecrets.file(target.id, 'ssh-key'), known_hosts_file: targetSecrets.file(target.id, 'known_hosts'),
    });
    expect(conf).not.toHaveProperty('pass');
    expect(rclone.lsjson.mock.calls.at(-1)).toEqual([targetSecrets.file(target.id, 'rclone.conf'), BOX.path, expect.any(AbortSignal)]);
    expect(targetSecrets.read(target.id, 'ssh-key')).toMatch(/^-----BEGIN PRIVATE KEY-----/);
  });

  it('takes a missing .ssh as no authorized_keys', async () => {
    const { target, keyFallback } = await serviceWith().addRemote(BOX);
    expect(keyFallback).toBe(false);
    expect(rclone.lsjson).toHaveBeenCalledWith(expect.any(String), '.ssh', expect.any(AbortSignal));
    expect(rclone.rcat).toHaveBeenCalledWith(
      expect.any(String), '.ssh/authorized_keys', `${serviceWith().publicKey(target.id)}\n`, expect.any(AbortSignal),
    );
  });

  /** After a fall-back: password in the file, no key, auth password in the database. */
  function expectFallback(result: { target: Target; keyFallback: boolean }): void {
    expect(result.keyFallback).toBe(true);
    expect(result.target.settings).toEqual({ ...settingsOf(BOX), auth: 'password' });
    expect(targets.get(result.target.id)!.settings).toMatchObject({ auth: 'password' });
    expect(targetSecrets.read(result.target.id, 'ssh-key')).toBeNull();
    expect(targetSecrets.read(result.target.id, 'ssh-key.pub')).toBeNull();
    expect(serviceWith().publicKey(result.target.id)).toBeNull();
    const conf = parseConfig(targetSecrets.read(result.target.id, 'rclone.conf')!).ziel!;
    expect(conf.pass).toBe(OBSCURED);
    expect(conf).not.toHaveProperty('key_file');
  }

  it('falls back to the password when the key cannot be deposited', async () => {
    rclone.rcat.mockRejectedValue(new RcloneError('rclone rcat', 'other', 1, 'permission denied'));
    expectFallback(await serviceWith().addRemote(BOX));
    expect(restic.init).toHaveBeenCalledTimes(1);
  });

  it('falls back to the password when the server does not take the key', async () => {
    rclone.lsjson.mockImplementation(async (config) => {
      if (!fs.readFileSync(config, 'utf8').includes('pass = ')) throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
      return null;
    });
    expectFallback(await serviceWith().addRemote(BOX));
    expect(rclone.rcat).toHaveBeenCalledTimes(1);
  });

  it('never writes authorized_keys when reading it failed', async () => {
    rclone.cat.mockRejectedValue(new RcloneError('rclone cat', 'other', 1, ''));
    expectFallback(await serviceWith().addRemote(BOX));
    expect(rclone.rcat).not.toHaveBeenCalled();
  });

  it('never writes authorized_keys when the listing shows it although reading found none', async () => {
    rclone.lsjson.mockImplementation(async (_config, remotePath) =>
      (remotePath === '.ssh' ? [{ name: 'authorized_keys', isDir: false }] : null));
    expectFallback(await serviceWith().addRemote(BOX));
    expect(rclone.rcat).not.toHaveBeenCalled();
  });

  it('never writes authorized_keys when listing .ssh failed', async () => {
    rclone.lsjson.mockImplementation(async (_config, remotePath) => {
      if (remotePath === '.ssh') throw new RcloneError('rclone lsjson', 'other', 1, '');
      return null;
    });
    expectFallback(await serviceWith().addRemote(BOX));
    expect(rclone.rcat).not.toHaveBeenCalled();
  });

  describe('when the server stops answering during the key deposit', () => {
    const handshake = (command: string): RcloneError => new RcloneError(command, 'other', 1, HANDSHAKE_DROPPED);

    /** The set-up ends as if it had ended before the deposit: nothing stored, the secrets of the id gone. */
    async function expectEnded(code: string): Promise<void> {
      const err = await serviceWith().addRemote(BOX).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code });
      expect(targets.list()).toEqual([]);
      const id = path.basename(path.dirname(configFor(rclone.lsjson, BOX.path)));
      expect(fs.existsSync(targetSecrets.dir(id))).toBe(false);
      expect(leftIn('targets')).toEqual([]);
      expect(restic.init).not.toHaveBeenCalled();
    }

    it('ends the set-up when mkdir .ssh is dropped in the handshake', async () => {
      rclone.mkdir.mockImplementation(async (_config, remotePath) => {
        if (remotePath === '.ssh') throw handshake('rclone mkdir');
      });
      await expectEnded('remote_unreachable');
      expect(rclone.cat).not.toHaveBeenCalled();
      expect(rclone.rcat).not.toHaveBeenCalled();
    });

    it('ends the set-up when reading authorized_keys is dropped in the handshake', async () => {
      rclone.cat.mockRejectedValue(handshake('rclone cat'));
      await expectEnded('remote_unreachable');
      expect(rclone.rcat).not.toHaveBeenCalled();
    });

    it('ends the set-up when listing .ssh is dropped in the handshake', async () => {
      rclone.lsjson.mockImplementation(async (_config, remotePath) => {
        if (remotePath === '.ssh') throw handshake('rclone lsjson');
        return null;
      });
      await expectEnded('remote_unreachable');
      expect(rclone.rcat).not.toHaveBeenCalled();
    });

    it('ends the set-up when writing authorized_keys is dropped in the handshake', async () => {
      rclone.rcat.mockRejectedValue(handshake('rclone rcat'));
      await expectEnded('remote_unreachable');
      expect(rclone.rcat).toHaveBeenCalledTimes(1);
    });

    it('ends the set-up with the code of a time limit when a call of the deposit runs out of time', async () => {
      rclone.cat.mockRejectedValue(new RcloneError('rclone cat', 'timed_out', null, '', 60_000));
      await expectEnded('remote_unreachable');
      expect(rclone.rcat).not.toHaveBeenCalled();
    });

    it('ends the set-up when mkdir .ssh shows another host key', async () => {
      rclone.mkdir.mockImplementation(async (_config, remotePath) => {
        if (remotePath === '.ssh') throw new RcloneError('rclone mkdir', 'host_key_changed', 1, 'knownhosts: key mismatch');
      });
      await expectEnded('target_host_key_changed');
      expect(rclone.cat).not.toHaveBeenCalled();
      expect(rclone.rcat).not.toHaveBeenCalled();
    });

    it('ends the set-up when rcat shows another host key', async () => {
      rclone.rcat.mockRejectedValue(new RcloneError('rclone rcat', 'host_key_changed', 1, 'knownhosts: key mismatch'));
      await expectEnded('target_host_key_changed');
      expect(rclone.rcat).toHaveBeenCalledTimes(1);
    });

    it('still falls back to the password for another failure of rcat', async () => {
      rclone.rcat.mockRejectedValue(new RcloneError('rclone rcat', 'other', 1, 'Failed to rcat: permission denied'));
      expectFallback(await serviceWith().addRemote(BOX));
      expect(rclone.rcat).toHaveBeenCalledTimes(1);
    });
  });

  it('logs in with the password when asked to, and deposits nothing', async () => {
    const { target, keyFallback } = await serviceWith().addRemote({ ...BOX, auth: 'password' });
    expect(keyFallback).toBe(false);
    expect(target.settings).toEqual({ ...settingsOf(BOX), auth: 'password' });
    expect(rclone.mkdir).not.toHaveBeenCalledWith(expect.any(String), '.ssh', expect.anything());
    expect(rclone.cat).not.toHaveBeenCalled();
    expect(rclone.rcat).not.toHaveBeenCalled();
    expect(parseConfig(targetSecrets.read(target.id, 'rclone.conf')!).ziel!.pass).toBe(OBSCURED);
  });

  it('makes the folder of a new target and inits it with the emergency key', async () => {
    const { target } = await serviceWith().addRemote(BOX);
    expect(rclone.mkdir).toHaveBeenCalledWith(expect.any(String), BOX.path, expect.any(AbortSignal));
    const repo = restic.init.mock.calls[0]![0];
    expect(repo).toMatchObject({ location: 'rclone:ziel:unraid-backup', limitUploadKib: 2441 });
    expect(restic.init.mock.calls[0]![2]).toEqual({});
    expect(restic.addKey).toHaveBeenCalledWith(repo, secrets.emergencyKeyFile(), expect.any(AbortSignal));
    expect(target).toMatchObject({ repoId: 'b'.repeat(64), chunkerFrom: null, name: 'Storage Box' });
  });

  it('takes over a target that lies there, and adds the emergency key only when it does not open it', async () => {
    rclone.lsjson.mockImplementation(async (_config, remotePath) =>
      (remotePath === BOX.path ? [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }, { name: 'data', isDir: true }] : null));
    restic.repositoryId.mockImplementation(async (repo) => {
      if (repo.passwordFile === secrets.emergencyKeyFile()) throw new ResticError('cat config', 'wrong_password', 12, '');
      return REPO_ID;
    });
    const { target } = await serviceWith().addRemote(BOX);
    expect(target.repoId).toBe(REPO_ID);
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.addKey).toHaveBeenCalledTimes(1);

    await expect(serviceWith().addRemote({ ...BOX, name: 'Noch einmal' })).rejects.toMatchObject({ code: 'already_added' });
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'wrong_password', 12, ''));
    await expect(serviceWith().addRemote({ ...BOX, name: 'Andere' })).rejects.toMatchObject({ code: 'target_wrong_password' });
    expect(leftIn('targets')).toEqual([target.id]);
  });

  it('answers in codes when the server cannot be reached, refuses the login or shows another key', async () => {
    scanHostKeys.mockRejectedValueOnce(new RcloneError('ssh-keyscan', 'not_found', 1, ''));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ name: 'TargetError', code: 'remote_unreachable' });
    expect(rclone.obscure).not.toHaveBeenCalled();
    scanHostKeys.mockRejectedValueOnce(new RcloneError('ssh-keyscan', 'timed_out', null, '', 15_000));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ code: 'remote_unreachable' });

    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'host_key_changed', 1, 'knownhosts: key mismatch'));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ code: 'target_host_key_changed' });
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, '', 90_000));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ code: 'remote_unreachable' });

    rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, ''));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ code: 'target_not_writable' });
    expect(restic.init).not.toHaveBeenCalled();
    expect(targets.list()).toEqual([]);
    expect(leftIn('targets')).toEqual([]);
  });

  it('takes a connection dropped during the handshake as not reachable', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, HANDSHAKE_DROPPED));
    const err = await serviceWith().addRemote(BOX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TargetError);
    expect(err).toMatchObject({ code: 'remote_unreachable' });
    expect(leftIn('targets')).toEqual([]);
  });

  it('stops at the first refused login and tries the password no more', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'auth_failed', 1, 'unable to authenticate'));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ name: 'TargetError', code: 'target_auth_failed' });
    expect(rclone.lsjson).toHaveBeenCalledTimes(1);
    for (const call of [rclone.mkdir, rclone.cat, rclone.rcat, rclone.about]) expect(call).not.toHaveBeenCalled();
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(leftIn('targets')).toEqual([]);
  });

  it('stops when the password is refused while the key is put in place, and does not fall back to it', async () => {
    rclone.cat.mockRejectedValueOnce(new RcloneError('rclone cat', 'auth_failed', 1, ''));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ name: 'TargetError', code: 'target_auth_failed' });
    expect(rclone.cat).toHaveBeenCalledTimes(1);
    expect(rclone.rcat).not.toHaveBeenCalled();
    // The listing of the folder and nothing after the refusal.
    expect(rclone.lsjson).toHaveBeenCalledTimes(1);
    expect(restic.init).not.toHaveBeenCalled();
    expect(leftIn('targets')).toEqual([]);
  });

  it('stores nothing and removes the secrets when restic fails', async () => {
    restic.init.mockRejectedValue(new ResticError('init', 'other', 1, `Fatal: create repository failed: ${OBSCURED}`));
    const err = await serviceWith().addRemote(BOX).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResticError);
    expect(err).toMatchObject({ kind: 'other', detail: '' });
    expect(JSON.stringify(err)).not.toContain(OBSCURED);
    expect(targets.list()).toEqual([]);
    const id = path.basename(path.dirname(configFor(rclone.lsjson, BOX.path)));
    expect(fs.existsSync(targetSecrets.dir(id))).toBe(false);
    expect(leftIn('targets')).toEqual([]);
  });

  it('refuses a folder with other content', async () => {
    rclone.lsjson.mockImplementation(async (_config, remotePath) =>
      (remotePath === BOX.path ? [{ name: 'urlaub.jpg', isDir: false }] : null));
    await expect(serviceWith().addRemote(BOX)).rejects.toMatchObject({ code: 'target_not_empty' });
    expect(restic.init).not.toHaveBeenCalled();
    expect(rclone.rcat).not.toHaveBeenCalled();
    expect(leftIn('targets')).toEqual([]);
  });

  it('takes a folder with only the marker as empty', async () => {
    rclone.lsjson.mockImplementation(async (_config, remotePath) =>
      (remotePath === BOX.path ? [{ name: SKIP_MARKER, isDir: false }] : null));
    await expect(serviceWith().addRemote(BOX)).resolves.toMatchObject({ keyFallback: false });
    expect(restic.init).toHaveBeenCalledTimes(1);
  });

  it('needs the backup password first, and refuses a taken name before it calls anything', async () => {
    targets.add({ name: 'Storage Box', kind: 'local', location: place, repoId: REPO_ID });
    await expect(serviceWith().addRemote({ ...BOX, name: 'STORAGE BOX' })).rejects.toMatchObject({ code: 'name_taken' });
    await expect(serviceWith().addRemote({ ...BOX, host: 'a b' })).rejects.toMatchObject({ code: 'invalid_input', field: 'host' });
    expect(scanHostKeys).not.toHaveBeenCalled();

    fs.rmSync(secrets.backupPasswordFile());
    await expect(serviceWith().addRemote({ ...BOX, name: 'Neu' })).rejects.toMatchObject({ code: 'backup_password_required' });
    expect(scanHostKeys).not.toHaveBeenCalled();
  });
});

describe('testConnection', () => {
  it('tests a connection in a folder of its own and removes it', async () => {
    let seen: string | null = null;
    rclone.lsjson.mockImplementation(async (config) => {
      seen = fs.readFileSync(config, 'utf8');
      expect(path.relative(path.join(configDir, 'secrets', 'tmp'), config).split(path.sep))
        .toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'rclone.conf']);
      if (process.platform !== 'win32') expect(fs.statSync(config).mode & 0o777).toBe(0o600);
      return null;
    });
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: true, folder: 'new', freeBytes: 820e9, totalBytes: 1e12 });
    expect(parseConfig(seen!).ziel!.pass).toBe(OBSCURED);
    expect(leftIn('tmp')).toEqual([]);
    expect(leftIn('targets')).toEqual([]);

    rclone.lsjson.mockRejectedValue(new RcloneError('rclone lsjson', 'other', 1, ''));
    await expect(serviceWith().testConnection(BOX)).rejects.toMatchObject({ name: 'RcloneError', detail: '' });
    expect(leftIn('tmp')).toEqual([]);
    expect(rclone.rcat).not.toHaveBeenCalled();
    expect(rclone.mkdir).not.toHaveBeenCalled();
    expect(targets.list()).toEqual([]);
  });

  it('stops at the first refused login and tries the password no more', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'auth_failed', 1, ''));
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: false, code: 'target_auth_failed' });
    expect(rclone.lsjson).toHaveBeenCalledTimes(1);
    expect(rclone.about).not.toHaveBeenCalled();
    expect(leftIn('tmp')).toEqual([]);
  });

  it('names the folder as it finds it, and the server it cannot reach', async () => {
    rclone.lsjson.mockResolvedValueOnce([]);
    expect(await serviceWith().testConnection(BOX)).toMatchObject({ ok: true, folder: 'empty' });
    rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
    expect(await serviceWith().testConnection(BOX)).toMatchObject({ ok: true, folder: 'target' });
    rclone.lsjson.mockResolvedValueOnce([{ name: 'a.txt', isDir: false }]);
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: false, code: 'target_not_empty' });
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
    scanHostKeys.mockRejectedValueOnce(new RcloneError('ssh-keyscan', 'not_found', 1, ''));
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: false, code: 'remote_unreachable' });
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, HANDSHAKE_DROPPED));
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: false, code: 'remote_unreachable' });
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'host_key_changed', 1, ''));
    expect(await serviceWith().testConnection(BOX)).toEqual({ ok: false, code: 'target_host_key_changed' });
    expect(leftIn('tmp')).toEqual([]);
  });
});

describe('check of a target over the internet', () => {
  it('checks a remote target by its id and its space', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const setSpace = vi.spyOn(targets, 'setSpace');
    expect(await serviceWith().check(t.id)).toEqual({ reachable: true, freeBytes: 820e9, totalBytes: 1e12 });
    expect(restic.repositoryId).toHaveBeenCalledWith(
      expect.objectContaining({ location: 'rclone:ziel:unraid-backup' }), expect.any(AbortSignal),
    );
    expect(rclone.about).toHaveBeenCalledWith(targetSecrets.file(t.id, 'rclone.conf'), expect.any(AbortSignal));
    expect(setSpace).toHaveBeenCalledWith(t.id, { freeBytes: 820e9, totalBytes: 1e12 }, expect.any(String));

    // Only the space fails: reachable, without space.
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
    expect(await serviceWith().check(t.id)).toEqual({ reachable: true, freeBytes: null, totalBytes: null });

    // Another target there.
    restic.repositoryId.mockResolvedValueOnce('f'.repeat(64));
    expect(await serviceWith().check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
  });

  it('tells a changed host key', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    restic.repositoryId.mockRejectedValueOnce(
      new ResticError('cat config', 'other', 1, 'rclone: ssh: handshake failed: knownhosts: key mismatch'),
    );
    expect(await serviceWith().check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 'host_key_changed' });
    restic.repositoryId.mockRejectedValueOnce(
      new ResticError('cat config', 'other', 1, 'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]'),
    );
    expect(await serviceWith().check(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 'auth_failed' });
    expect(rclone.about).not.toHaveBeenCalled();
  });

  it('answers within its limit when restic does not answer', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    restic.repositoryId.mockImplementation(() => new Promise(() => {}));
    expect(await serviceWith({ limits: LIMITS_50 }).check(t.id))
      .toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
  });
});

describe('two targets in one call', () => {
  /** A store whose clock goes one minute on with every target. */
  function storeWithClock(): TargetStore {
    let minute = 0;
    return new TargetStore(db, () => new Date(Date.UTC(2026, 10, 1, 0, minute++)));
  }

  it('inits a new local target with the chunker of the oldest reachable target', async () => {
    const store = storeWithClock();
    store.add({ name: 'Alte Platte', kind: 'local', location: path.join(dataRoot, 'disk3', 'weg'), repoId: newRepoId() });
    const box = remoteTarget('Storage Box', { repoId: REPO_ID, store });
    const younger = remoteTarget('Zweite Box', { store, path: 'zweite' });
    // Both boxes are reachable.
    restic.repositoryId.mockImplementation(async (r) => (r.location === 'rclone:ziel:zweite' ? younger.repoId : REPO_ID));
    const service = serviceWith();

    const made = await service.addLocal('Lokale Platte', place);
    expect(made.chunkerFrom).toBe(box.id);
    expect(targets.get(made.id)!.chunkerFrom).toBe(box.id);
    const [repo, , options] = restic.init.mock.calls[0]!;
    expect(repo).toEqual({ location: place, passwordFile: secrets.backupPasswordFile() });
    expect(options).toEqual({ chunkerFrom: service.access(box) });

    // A target on a path that is reachable comes first, with its access and nothing else.
    const second = path.join(dataRoot, 'disk2', 'backup');
    fs.mkdirSync(second, { recursive: true });
    restic.repositoryId.mockImplementation(async (r) => (r.location === place ? 'b'.repeat(64) : REPO_ID));
    restic.init.mockResolvedValueOnce('c'.repeat(64));
    const next = await service.addLocal('Zweite Platte', second);
    expect(next.chunkerFrom).toBe(made.id);
    expect(restic.init.mock.calls[1]![2]).toEqual({ chunkerFrom: { location: place, passwordFile: secrets.backupPasswordFile() } });
  });

  it('inits a first target without a chunker', async () => {
    const made = await serviceWith().addLocal('Lokale Platte', place);
    expect(made.chunkerFrom).toBeNull();
    expect(restic.init.mock.calls[0]![2]).toEqual({});
  });

  it('inits a new target over rclone with the chunker of a target on a path', async () => {
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const { target } = await serviceWith().addRemote(BOX);
    expect(target.chunkerFrom).toBe(local.id);
    expect(restic.init.mock.calls[0]![2]).toEqual({ chunkerFrom: { location: place, passwordFile: secrets.backupPasswordFile() } });
    expect(restic.init.mock.calls[0]![0].env!.RCLONE_CONFIG).toBe(targetSecrets.file(target.id, 'rclone.conf'));
  });

  it('writes a renewed token back and removes the merged file, also when init fails', async () => {
    const source = remoteTarget('Alte Box', { repoId: REPO_ID, path: 'alt', conf: `${PASSWORD_CONF}token = {"t":"alt"}\n` });
    const seen: { quelle: RepoAccess; ziel: RepoAccess; file: string }[] = [];
    restic.init.mockImplementation(async (repo, _signal, options) => {
      const from = options!.chunkerFrom!;
      const file = repo.env!.RCLONE_CONFIG!;
      seen.push({ quelle: from, ziel: repo, file });
      expect(fs.readFileSync(file, 'utf8')).toMatch(/^\[quelle\][\s\S]*\[ziel\]/);
      // rclone renews the token of the source, as it does for a cloud.
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('token = {"t":"alt"}', 'token = {"t":"neu"}'));
      if (seen.length === 2) throw new ResticError('init', 'other', 1, '');
      return 'd'.repeat(64);
    });

    const { target } = await serviceWith().addRemote(BOX);
    expect(target.chunkerFrom).toBe(source.id);
    const [first] = seen;
    expect(path.relative(path.join(configDir, 'secrets', 'tmp'), first!.file).split(path.sep))
      .toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'rclone.conf']);
    expect(first!.quelle).toMatchObject({ location: 'rclone:quelle:alt', env: { RCLONE_CONFIG: first!.file } });
    expect(first!.ziel).toMatchObject({ location: 'rclone:ziel:unraid-backup', env: { RCLONE_CONFIG: first!.file } });
    expect(parseConfig(targetSecrets.read(source.id, 'rclone.conf')!).ziel!.token).toBe('{"t":"neu"}');
    expect(leftIn('tmp')).toEqual([]);

    // Once more, and init fails: the token comes back all the same, and the merged file goes.
    targetSecrets.write(source.id, 'rclone.conf', `${PASSWORD_CONF}token = {"t":"alt"}\n`);
    await expect(serviceWith().addRemote({ ...BOX, name: 'Dritte Box', path: 'dritte' })).rejects.toBeInstanceOf(ResticError);
    expect(parseConfig(targetSecrets.read(source.id, 'rclone.conf')!).ziel!.token).toBe('{"t":"neu"}');
    expect(fs.existsSync(seen[1]!.file)).toBe(false);
    expect(leftIn('tmp')).toEqual([]);
    expect(targets.list().map((t) => t.name)).toEqual(['Alte Box', 'Storage Box']);
  });

  it('inits without a chunker when no target is reachable', async () => {
    remoteTarget('Alte Box', { repoId: 'f'.repeat(64) });
    const { target } = await serviceWith().addRemote(BOX);
    expect(target.chunkerFrom).toBeNull();
    expect(restic.init.mock.calls[0]![2]).toEqual({});
  });
});

describe('withTwoTargets', () => {
  /** A made-up token of a cloud: its values begin with ub-test-, so that the tests can look for them. */
  const tokenOf = (n: number): string =>
    JSON.stringify({ access_token: `ub-test-A${n}`, token_type: 'Bearer', refresh_token: `ub-test-R${n}`, expiry: '2026-12-04T13:00:00Z' });
  /** The files of a Storage Box, a OneDrive and a Google Drive target, written out as the tests compare them byte for byte. */
  const boxConf = (user: string): string =>
    `[ziel]\ntype = sftp\nhost = h.de\nuser = ${user}\nport = 23\npass = ub-test-pass-${user}\nknown_hosts_file = k\n`;
  const oneDriveConf = (n: number): string =>
    `[ziel]\ntype = onedrive\ntoken = ${tokenOf(n)}\ndrive_id = abc123\ndrive_type = personal\n`;
  const driveConf = (n: number): string =>
    `[ziel]\ntype = drive\nclient_id = 123-ub.apps.googleusercontent.com\nclient_secret = ub-test-client-secret\ntoken = ${tokenOf(n)}\nscope = drive\n`;

  function oneDriveTarget(name: string, conf: string): Target {
    const id = randomUUID();
    const t = targets.add({
      id, name, kind: 'onedrive', repoId: newRepoId(), settings: { path: 'Quelle-Ordner', driveId: 'abc123', driveType: 'personal' },
      uploadLimitMbit: 20, signin: 'ok',
    });
    targetSecrets.write(id, 'rclone.conf', conf);
    return t;
  }

  function driveTarget(name: string, conf: string): Target {
    const id = randomUUID();
    const t = targets.add({ id, name, kind: 'gdrive', repoId: newRepoId(), settings: { path: 'Ziel-Ordner' }, uploadLimitMbit: 20, signin: 'ok' });
    targetSecrets.write(id, 'rclone.conf', conf);
    return t;
  }

  /** What the call was given, and the merged file as it was during the call. */
  interface Seen { dest: RepoAccess; source: RepoAccess; file: string | undefined; merged: string | null; tmp: string[] }

  /** A call that records what it was given, and then does `then` (rclone renewing a token, restic failing). */
  function recording(seen: Seen[], then: (file: string | undefined) => Promise<string> = async () => 'fertig') {
    return vi.fn(async (dest: RepoAccess, source: RepoAccess): Promise<string> => {
      const file = dest.env?.RCLONE_CONFIG;
      const merged = file !== undefined && file.startsWith(path.join(configDir, 'secrets', 'tmp')) ? fs.readFileSync(file, 'utf8') : null;
      seen.push({ dest, source, file, merged, tmp: leftIn('tmp') });
      return then(file);
    });
  }

  /** The merged file with both tokens replaced, as rclone writes it after renewing them. */
  function renew(file: string | undefined, pairs: [string, string][]): void {
    let text = fs.readFileSync(file!, 'utf8');
    for (const [from, to] of pairs) text = text.replace(from, to);
    fs.writeFileSync(file!, text);
  }

  it('a source on a path and a destination over rclone: one call with both accesses, no merged file', async () => {
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const box = remoteTarget('Storage Box', { conf: boxConf('ziel') });
    const service = serviceWith();
    const seen: Seen[] = [];
    const call = recording(seen);

    expect(await service.withTwoTargets(local, box, call)).toBe('fertig');
    expect(call).toHaveBeenCalledTimes(1);
    expect(seen[0]!.source).toEqual(service.access(local));
    expect(seen[0]!.source.location).toBe(place);
    expect(seen[0]!.dest).toEqual(service.access(box));
    expect(seen[0]!.dest.env!.RCLONE_CONFIG).toBe(targetSecrets.file(box.id, 'rclone.conf'));
    expect(seen[0]!.tmp).toEqual([]);
    expect(leftIn('tmp')).toEqual([]);
    expect(targetSecrets.read(box.id, 'rclone.conf')).toBe(boxConf('ziel'));

    // And the other way round: a destination on a path.
    seen.length = 0;
    expect(await service.withTwoTargets(box, local, call)).toBe('fertig');
    expect(seen[0]!.source).toEqual(service.access(box));
    expect(seen[0]!.dest).toEqual(service.access(local));
    expect(seen[0]!.tmp).toEqual([]);
    expect(leftIn('tmp')).toEqual([]);
  });

  it('both over rclone: one merged file with [quelle] and [ziel], named by both accesses at rclone:quelle:<folder> and rclone:ziel:<folder>', async () => {
    const source = remoteTarget('Alte Box', { path: 'alt', conf: boxConf('quelle') });
    const dest = remoteTarget('Neue Box', { path: 'neu', conf: boxConf('ziel'), uploadLimitMbit: 10 });
    const service = serviceWith();
    const seen: Seen[] = [];
    let modes: { file: number; dir: number } | null = null;
    const call = recording(seen, async (file) => {
      modes = { file: fs.statSync(file!).mode & 0o777, dir: fs.statSync(path.dirname(file!)).mode & 0o777 };
      return 'fertig';
    });

    expect(await service.withTwoTargets(source, dest, call)).toBe('fertig');
    const [{ dest: d, source: s, file, merged, tmp }] = seen as [Seen];
    expect(path.relative(path.join(configDir, 'secrets', 'tmp'), file!).split(path.sep))
      .toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'rclone.conf']);
    expect(tmp).toEqual([path.basename(path.dirname(file!))]);
    expect(parseConfig(merged!)).toEqual({ quelle: parseConfig(boxConf('quelle')).ziel, ziel: parseConfig(boxConf('ziel')).ziel });
    const env = { RCLONE_CONFIG: file, RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') };
    expect(d).toEqual({ ...service.access(dest), env });
    expect(d.location).toBe('rclone:ziel:neu');
    expect(d.limitUploadKib).toBe(service.access(dest).limitUploadKib);
    expect(s).toEqual({ ...service.access(source), location: 'rclone:quelle:alt', env });
    if (process.platform !== 'win32') expect(modes).toEqual({ file: 0o600, dir: 0o700 });
    // The files of the targets stay as they were: nothing was renewed.
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(boxConf('quelle'));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(boxConf('ziel'));
    expect(leftIn('tmp')).toEqual([]);
  });

  it('the merged folder is gone after success, a throw, a time limit and an abort', async () => {
    const source = remoteTarget('Alte Box', { path: 'alt' });
    const dest = remoteTarget('Neue Box', { path: 'neu' });
    const service = serviceWith();
    const outcomes: (() => Promise<string>)[] = [
      async () => 'fertig',
      async () => { throw new Error('kaputt'); },
      async () => { throw new TimeLimitError(50); },
      async () => { throw new ResticError('copy', 'cancelled', null, ''); },
    ];
    for (const outcome of outcomes) {
      const seen: Seen[] = [];
      const result = await service.withTwoTargets(source, dest, recording(seen, outcome)).catch((e: unknown) => e);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.merged).toMatch(/^\[quelle\][\s\S]*\[ziel\]/);
      expect(fs.existsSync(path.dirname(seen[0]!.file!))).toBe(false);
      expect(leftIn('tmp')).toEqual([]);
      if (result !== 'fertig') expect(result).toBeInstanceOf(Error);
    }
  });

  it('a token renewed in [quelle] goes into the file of the source and one in [ziel] into the file of the destination', async () => {
    const source = oneDriveTarget('OneDrive', oneDriveConf(0));
    const dest = driveTarget('Google Drive', driveConf(1));
    const service = serviceWith();
    const seen: Seen[] = [];
    const call = recording(seen, async (file) => {
      renew(file, [[tokenOf(0), tokenOf(5)], [tokenOf(1), tokenOf(6)]]);
      return 'fertig';
    });

    await service.withTwoTargets(source, dest, call);
    expect(parseConfig(seen[0]!.merged!)).toMatchObject({ quelle: { type: 'onedrive', token: tokenOf(0) }, ziel: { type: 'drive', token: tokenOf(1) } });
    expect(seen[0]!.source.location).toBe('rclone:quelle:Quelle-Ordner');
    expect(seen[0]!.dest.location).toBe('rclone:ziel:Ziel-Ordner');
    // Each token into its own file; every other line of each file stays byte for byte.
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(5));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(6));

    // Only the source renewed: the file of the destination is not written.
    const before = fs.statSync(targetSecrets.file(dest.id, 'rclone.conf')).mtimeMs;
    seen.length = 0;
    await service.withTwoTargets(source, dest, recording(seen, async (file) => {
      renew(file, [[tokenOf(5), tokenOf(7)]]);
      return 'fertig';
    }));
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(7));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(6));
    expect(fs.statSync(targetSecrets.file(dest.id, 'rclone.conf')).mtimeMs).toBe(before);

    // Only the destination renewed.
    seen.length = 0;
    await service.withTwoTargets(source, dest, recording(seen, async (file) => {
      renew(file, [[tokenOf(6), tokenOf(8)]]);
      return 'fertig';
    }));
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(7));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(8));
    expect(leftIn('tmp')).toEqual([]);
  });

  it('tokens are written back also when the call throws', async () => {
    const source = oneDriveTarget('OneDrive', oneDriveConf(0));
    const dest = driveTarget('Google Drive', driveConf(1));
    const failed = new ResticError('copy', 'other', 1, '');
    const seen: Seen[] = [];
    const call = recording(seen, async (file) => {
      renew(file, [[tokenOf(0), tokenOf(5)], [tokenOf(1), tokenOf(6)]]);
      throw failed;
    });

    await expect(serviceWith().withTwoTargets(source, dest, call)).rejects.toBe(failed);
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(5));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(6));
    expect(leftIn('tmp')).toEqual([]);
  });

  it("a token renewed in the merged file is not written back when the target's file got another token during the call", async () => {
    const service = serviceWith();
    // The source's file gets a new sign-in during the call: it keeps it; the destination's file gets the renewed token.
    const source = oneDriveTarget('OneDrive', oneDriveConf(0));
    const dest = driveTarget('Google Drive', driveConf(1));
    await service.withTwoTargets(source, dest, recording([], async (file) => {
      renew(file, [[tokenOf(0), tokenOf(5)], [tokenOf(1), tokenOf(6)]]);
      targetSecrets.write(source.id, 'rclone.conf', oneDriveConf(9));
      return 'fertig';
    }));
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(9));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(6));

    // The same for the destination's file; the source's gets the renewed token (it still holds 9, as at the start).
    await service.withTwoTargets(source, dest, recording([], async (file) => {
      renew(file, [[tokenOf(9), tokenOf(10)], [tokenOf(6), tokenOf(11)]]);
      targetSecrets.write(dest.id, 'rclone.conf', driveConf(12));
      throw new ResticError('copy', 'other', 1, '');
    })).catch(() => undefined);
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(10));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(12));

    // A file that is gone during the call is not written again.
    await service.withTwoTargets(source, dest, recording([], async (file) => {
      renew(file, [[tokenOf(10), tokenOf(13)], [tokenOf(12), tokenOf(14)]]);
      fs.rmSync(targetSecrets.file(dest.id, 'rclone.conf'));
      return 'fertig';
    }));
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(13));
    expect(fs.existsSync(targetSecrets.file(dest.id, 'rclone.conf'))).toBe(false);
    expect(leftIn('tmp')).toEqual([]);
  });

  it('a file that still holds the starting token gets the renewed one', async () => {
    // Every other line of the file may have changed during the call: the renewed token goes in, the changed lines stay.
    const source = oneDriveTarget('OneDrive', oneDriveConf(0));
    const dest = driveTarget('Google Drive', driveConf(1));
    const changed = driveConf(1).replace('client_secret = ub-test-client-secret', 'client_secret = ub-test-client-secret-neu');
    await serviceWith().withTwoTargets(source, dest, recording([], async (file) => {
      renew(file, [[tokenOf(0), tokenOf(5)], [tokenOf(1), tokenOf(6)]]);
      targetSecrets.write(dest.id, 'rclone.conf', changed);
      return 'fertig';
    }));
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(oneDriveConf(5));
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(changed.replace(tokenOf(1), tokenOf(6)));
  });

  it('a write-back that fails for the source still writes the token of the destination', async () => {
    const source = oneDriveTarget('OneDrive', oneDriveConf(0));
    const dest = driveTarget('Google Drive', driveConf(1));
    const sourceFile = targetSecrets.file(source.id, 'rclone.conf');
    await serviceWith().withTwoTargets(source, dest, recording([], async (file) => {
      renew(file, [[tokenOf(0), tokenOf(5)], [tokenOf(1), tokenOf(6)]]);
      // The source's file cannot be read any more: a folder in its place.
      fs.rmSync(sourceFile);
      fs.mkdirSync(sourceFile);
      return 'fertig';
    }));
    expect(fs.statSync(sourceFile).isDirectory()).toBe(true);
    expect(targetSecrets.read(dest.id, 'rclone.conf')).toBe(driveConf(6));
    expect(leftIn('tmp')).toEqual([]);
  });

  /** fsp.rm fails once for a folder under secrets/tmp, as a busy folder on Windows would; every other call goes through. */
  function tmpFolderStaysOnce(): void {
    const real = fsp.rm;
    let failed = false;
    vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
      if (!failed && String(target).startsWith(path.join(configDir, 'secrets', 'tmp'))) {
        failed = true;
        throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
      }
      return real(target, options);
    });
  }

  it('the result of the call survives a temp folder that cannot be removed', async () => {
    const source = remoteTarget('Alte Box', { path: 'alt' });
    const dest = remoteTarget('Neue Box', { path: 'neu' });
    tmpFolderStaysOnce();
    expect(await serviceWith().withTwoTargets(source, dest, async () => 'fertig')).toBe('fertig');
    // The folder is left for clearTargetTmp at the next start.
    expect(leftIn('tmp')).toHaveLength(1);
  });

  it('the error of the call survives a temp folder that cannot be removed', async () => {
    const source = remoteTarget('Alte Box', { path: 'alt' });
    const dest = remoteTarget('Neue Box', { path: 'neu' });
    const failed = new ResticError('copy', 'locked', 11, '');
    tmpFolderStaysOnce();
    await expect(serviceWith().withTwoTargets(source, dest, async () => { throw failed; })).rejects.toBe(failed);
    expect(leftIn('tmp')).toHaveLength(1);
  });

  it('the error of the call is thrown on after the clean-up', async () => {
    const source = remoteTarget('Alte Box', { path: 'alt' });
    const dest = remoteTarget('Neue Box', { path: 'neu' });
    const failed = new ResticError('copy', 'locked', 11, '');
    const seen: Seen[] = [];
    const call = recording(seen, async () => {
      throw failed;
    });

    let goneWhenThrown: boolean | null = null;
    const err = await serviceWith().withTwoTargets(source, dest, call).catch((e: unknown) => {
      goneWhenThrown = !fs.existsSync(path.dirname(seen[0]!.file!));
      return e;
    });
    expect(err).toBe(failed);
    expect(goneWhenThrown).toBe(true);
    expect(leftIn('tmp')).toEqual([]);
  });

  it('no pass or token value in the arguments of the call', async () => {
    const box = remoteTarget('Storage Box', { path: 'box', conf: boxConf('ziel') });
    const oneDrive = oneDriveTarget('OneDrive', oneDriveConf(0));
    const drive = driveTarget('Google Drive', driveConf(1));
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const service = serviceWith();
    const seen: Seen[] = [];
    for (const [source, dest] of [[oneDrive, drive], [box, oneDrive], [drive, box], [local, drive], [box, local]] as const) {
      await service.withTwoTargets(source, dest, recording(seen));
    }
    expect(seen).toHaveLength(5);
    for (const { dest, source } of seen) {
      for (const access of [dest, source]) {
        expect(access.location).not.toContain('ub-test-');
        expect(JSON.stringify(access.options ?? [])).not.toContain('ub-test-');
        expect(JSON.stringify(access)).not.toContain('ub-test-');
      }
    }
  });

  it('a target over rclone without its file: TypeError, nothing written', async () => {
    const service = serviceWith();
    for (const missing of ['source', 'dest'] as const) {
      const source = remoteTarget(`Alte Box ${missing}`, { path: `alt-${missing}`, conf: boxConf('quelle') });
      const dest = remoteTarget(`Neue Box ${missing}`, { path: `neu-${missing}`, conf: boxConf('ziel') });
      const gone = missing === 'source' ? source : dest;
      const kept = missing === 'source' ? dest : source;
      fs.rmSync(targetSecrets.file(gone.id, 'rclone.conf'));
      const before = targetSecrets.read(kept.id, 'rclone.conf');
      const call = vi.fn(async () => 'fertig');

      await expect(service.withTwoTargets(source, dest, call)).rejects.toBeInstanceOf(TypeError);
      expect(call).not.toHaveBeenCalled();
      expect(leftIn('tmp')).toEqual([]);
      expect(fs.existsSync(targetSecrets.file(gone.id, 'rclone.conf'))).toBe(false);
      expect(targetSecrets.read(kept.id, 'rclone.conf')).toBe(before);
    }
  });

  it('init with the chunker of a source over rclone works as before', async () => {
    const source = remoteTarget('Alte Box', { repoId: REPO_ID, path: 'alt', conf: boxConf('quelle') });
    const seen: { repo: RepoAccess; from: RepoAccess; merged: string }[] = [];
    restic.init.mockImplementation(async (repo, _signal, options) => {
      seen.push({ repo, from: options!.chunkerFrom!, merged: fs.readFileSync(repo.env!.RCLONE_CONFIG!, 'utf8') });
      return 'd'.repeat(64);
    });

    const { target } = await serviceWith().addRemote(BOX);
    expect(target.chunkerFrom).toBe(source.id);
    expect(seen).toHaveLength(1);
    const [{ repo, from, merged }] = seen as [(typeof seen)[number]];
    const sections = parseConfig(merged);
    expect(sections.quelle).toEqual(parseConfig(boxConf('quelle')).ziel);
    expect(sections.ziel).toMatchObject({ type: 'sftp', host: BOX.host, user: BOX.user });
    expect(from.location).toBe('rclone:quelle:alt');
    expect(repo.location).toBe('rclone:ziel:unraid-backup');
    expect(from.env).toEqual(repo.env);
    expect(fs.existsSync(repo.env!.RCLONE_CONFIG!)).toBe(false);
    expect(leftIn('tmp')).toEqual([]);
    expect(targetSecrets.read(source.id, 'rclone.conf')).toBe(boxConf('quelle'));
  });
});

describe('two S3 targets in one call (SD3)', () => {
  /** Two made-up keys of two stores, as the tests of S3 look for them. */
  const KEY_A = { accessKeyId: 'UBTESTKENNUNG0000001', secretAccessKey: 'ub-test-s3-geheim-0123456789abcdefghijklmnop' };
  const KEY_B = { accessKeyId: 'UBTESTKENNUNG0000002', secretAccessKey: 'ub-test-s3-geheim-zweiter-schluessel-00000000' };
  const ALL_KEYS = [KEY_A.accessKeyId, KEY_A.secretAccessKey, KEY_B.accessKeyId, KEY_B.secretAccessKey];

  /** An S3 target as the handler stores one, with its s3.json. */
  function s3Target(name: string, bucket: string, key: typeof KEY_A, over: { uploadLimitMbit?: number | null; bucketLookup?: 'dns' | 'auto' } = {}): Target {
    const id = randomUUID();
    const t = targets.add({
      id, name, kind: 's3', repoId: newRepoId(), uploadLimitMbit: over.uploadLimitMbit ?? null,
      settings: {
        provider: 'other', endpoint: '192.168.178.30:9000', region: 'us-east-1', bucket, path: 'unraid-backup', bucketLookup: over.bucketLookup ?? 'auto',
      },
    });
    targetSecrets.write(id, 's3.json', JSON.stringify(key));
    return t;
  }

  /** The section of the source A as the design writes it (section 3). */
  const QUELLE_A = {
    type: 's3', provider: 'Other', env_auth: 'false', access_key_id: KEY_A.accessKeyId, secret_access_key: KEY_A.secretAccessKey,
    endpoint: 'https://192.168.178.30:9000', region: 'us-east-1', force_path_style: 'true', no_check_bucket: 'true',
  };

  interface Seen { dest: RepoAccess; source: RepoAccess; file: string | undefined; content: string | null; tmp: string[]; modes: { file: number; dir: number } | null }

  /** A call that records what it was given, the file of the source while it ran, and then does `then`. */
  function recording(seen: Seen[], then: () => Promise<string> = async () => 'fertig') {
    return vi.fn(async (dest: RepoAccess, source: RepoAccess): Promise<string> => {
      const file = source.env?.RCLONE_CONFIG;
      const ours = file !== undefined && file.startsWith(path.join(configDir, 'secrets', 'tmp'));
      seen.push({
        dest, source, file, tmp: leftIn('tmp'),
        content: ours ? fs.readFileSync(file, 'utf8') : null,
        modes: ours ? { file: fs.statSync(file).mode & 0o777, dir: fs.statSync(path.dirname(file)).mode & 0o777 } : null,
      });
      return then();
    });
  }

  it('two S3 targets: the source is read over rclone:quelle with its own key, the destination over AWS_*', async () => {
    const a = s3Target('S3 A', 'ub-test-a', KEY_A);
    const b = s3Target('S3 B', 'ub-test-b', KEY_B, { uploadLimitMbit: 10, bucketLookup: 'dns' });
    const service = serviceWith();
    const seen: Seen[] = [];

    expect(await service.withTwoTargets(a, b, recording(seen))).toBe('fertig');
    const [{ dest, source, file, content, tmp }] = seen as [Seen];
    expect(path.relative(path.join(configDir, 'secrets', 'tmp'), file!).split(path.sep)).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'rclone.conf']);
    expect(tmp).toEqual([path.basename(path.dirname(file!))]);
    // The destination exactly as always: AWS_* with its own key, its option, its upload limit.
    expect(dest).toEqual(service.access(b));
    expect(dest.env).toMatchObject({ AWS_ACCESS_KEY_ID: KEY_B.accessKeyId, AWS_SECRET_ACCESS_KEY: KEY_B.secretAccessKey });
    // The source over rclone's s3, with its key only in its section of the file.
    expect(source).toEqual({
      location: 'rclone:quelle:ub-test-a/unraid-backup',
      passwordFile: secrets.backupPasswordFile(),
      env: { RCLONE_CONFIG: file, RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') },
      options: rcloneOptions('/usr/local/bin/rclone'),
    });
    expect(parseConfig(content!)).toEqual({ quelle: QUELLE_A });
    expect(content).not.toContain(KEY_B.secretAccessKey);
    expect(leftIn('tmp')).toEqual([]);

    // A new S3 target takes the chunker of an S3 target the same way (initFrom): init sees the source over rclone:quelle.
    rclone.lsjson.mockResolvedValue([]);
    restic.repositoryId.mockImplementation(async (repo) => {
      if (repo.location.includes('/ub-test-a/')) return a.repoId;
      throw new ResticError('cat config', 'repo_missing', 10, '');
    });
    targets.remove(b.id);
    const inits: { repo: RepoAccess; from: RepoAccess; content: string }[] = [];
    restic.init.mockImplementation(async (repo, _signal, options) => {
      const from = options!.chunkerFrom!;
      inits.push({ repo, from, content: fs.readFileSync(from.env!.RCLONE_CONFIG!, 'utf8') });
      return 'c'.repeat(64);
    });
    const made = await service.addKind('s3', {
      kind: 's3', name: 'S3 C', provider: 'other', endpoint: '192.168.178.31:9000', bucket: 'ub-test-c', path: 'unraid-backup', ...KEY_B,
    });
    expect(made.chunkerFrom).toBe(a.id);
    const [{ repo, from, content: during }] = inits as [(typeof inits)[number]];
    expect(repo).toEqual(service.access(made));
    expect(from).toMatchObject({ location: 'rclone:quelle:ub-test-a/unraid-backup', options: rcloneOptions('/usr/local/bin/rclone') });
    expect(parseConfig(during)).toEqual({ quelle: QUELLE_A });
    expect(fs.existsSync(from.env!.RCLONE_CONFIG!)).toBe(false);
    expect(leftIn('tmp')).toEqual([]);
  });

  it('two S3 targets: the [quelle] file holds the source key, is private and is gone after success, a throw and an abort', async () => {
    const a = s3Target('S3 A', 'ub-test-a', KEY_A);
    const b = s3Target('S3 B', 'ub-test-b', KEY_B);
    const service = serviceWith();
    const outcomes: (() => Promise<string>)[] = [
      async () => 'fertig',
      async () => { throw new Error('kaputt'); },
      async () => { throw new TimeLimitError(50); },
      async () => { throw new ResticError('copy', 'cancelled', null, ''); },
    ];
    for (const outcome of outcomes) {
      const seen: Seen[] = [];
      const result = await service.withTwoTargets(a, b, recording(seen, outcome)).catch((e: unknown) => e);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.content).toContain(KEY_A.secretAccessKey);
      expect(seen[0]!.content).toContain(KEY_A.accessKeyId);
      if (process.platform !== 'win32') expect(seen[0]!.modes).toEqual({ file: 0o600, dir: 0o700 });
      expect(fs.existsSync(path.dirname(seen[0]!.file!))).toBe(false);
      expect(leftIn('tmp')).toEqual([]);
      if (result !== 'fertig') expect(result).toBeInstanceOf(Error);
    }
    // The key files of both targets stay as they were.
    expect(JSON.parse(targetSecrets.read(a.id, 's3.json')!)).toEqual(KEY_A);
    expect(JSON.parse(targetSecrets.read(b.id, 's3.json')!)).toEqual(KEY_B);
  });

  it('S3 with a path or a target over rclone is one call as before', async () => {
    const s3 = s3Target('S3', 'ub-test-a', KEY_A, { uploadLimitMbit: 10 });
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const box = remoteTarget('Storage Box', { path: 'box' });
    const service = serviceWith();
    for (const [source, dest] of [[s3, local], [local, s3], [s3, box], [box, s3]] as const) {
      const seen: Seen[] = [];
      const call = recording(seen);
      expect(await service.withTwoTargets(source, dest, call)).toBe('fertig');
      expect(call).toHaveBeenCalledOnce();
      expect(seen[0]!.source).toEqual(service.access(source));
      expect(seen[0]!.dest).toEqual(service.access(dest));
      expect(seen[0]!.tmp).toEqual([]);
      expect(leftIn('tmp')).toEqual([]);
    }
    expect(targetSecrets.read(box.id, 'rclone.conf')).toBe(PASSWORD_CONF);
  });

  it('no key in location, options or an error of the call', async () => {
    const a = s3Target('S3 A', 'ub-test-a', KEY_A);
    const b = s3Target('S3 B', 'ub-test-b', KEY_B, { bucketLookup: 'dns' });
    const service = serviceWith();
    const seen: Seen[] = [];
    await service.withTwoTargets(a, b, recording(seen));
    await service.withTwoTargets(b, a, recording(seen));
    for (const { dest, source } of seen) {
      expect(Object.keys(source.env!).sort()).toEqual(['RCLONE_CACHE_DIR', 'RCLONE_CONFIG']);
      for (const access of [dest, source]) {
        for (const key of ALL_KEYS) {
          expect(access.location).not.toContain(key);
          expect(JSON.stringify(access.options ?? [])).not.toContain(key);
        }
      }
    }

    // A source whose key file does not fit: a TypeError that names no value, before anything is written or called.
    targetSecrets.write(a.id, 's3.json', JSON.stringify({ ...KEY_A, extra: KEY_B.secretAccessKey }));
    const call = vi.fn(async () => 'fertig');
    const error = await service.withTwoTargets(a, b, call).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    for (const key of ALL_KEYS) expect(`${String(error)} ${(error as Error).stack ?? ''}`).not.toContain(key);
    expect(call).not.toHaveBeenCalled();
    expect(leftIn('tmp')).toEqual([]);

    // The error of the call is thrown on as it is, after the file is gone.
    targetSecrets.write(a.id, 's3.json', JSON.stringify(KEY_A));
    const failed = new ResticError('copy', 'other', 1, '');
    await expect(service.withTwoTargets(a, b, async () => { throw failed; })).rejects.toBe(failed);
    expect(leftIn('tmp')).toEqual([]);
  });
});

describe('the chunker polynomial after a check', () => {
  const POLYNOMIAL = '3dea92648f6e83';
  let repositoryConfig: Mock<ResticClient['repositoryConfig']>;

  const OTHER_ID = 'e'.repeat(64);

  beforeEach(() => {
    target = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    // restic finds REPO_ID at place and OTHER_ID anywhere else.
    const idAt = (repo: RepoAccess): string => (repo.location === place ? REPO_ID : OTHER_ID);
    restic.repositoryId.mockImplementation(async (repo) => idAt(repo));
    repositoryConfig = vi.fn<ResticClient['repositoryConfig']>(async (repo) => ({ id: idAt(repo), chunkerPolynomial: POLYNOMIAL }));
    (restic as unknown as { repositoryConfig: typeof repositoryConfig }).repositoryConfig = repositoryConfig;
  });

  /** A second target on a path, in a folder of its own. */
  function secondTarget(): Target {
    const second = path.join(dataRoot, 'disk2', 'backup');
    fs.mkdirSync(second, { recursive: true });
    return targets.add({ name: 'Zweite Platte', kind: 'local', location: second, repoId: OTHER_ID });
  }

  /** What a check of the target on a path answers when it reaches it: the answer as it was before (its space changes). */
  const REACHED = { reachable: true, freeBytes: expect.any(Number), totalBytes: expect.any(Number) };

  it('a reachable check stores the polynomial once', async () => {
    const service = serviceWith();
    expect(targets.chunkerPolynomial(target.id)).toBeNull();
    const health = await service.check(target.id);
    expect(health).toEqual(REACHED);
    expect(health).not.toHaveProperty('timedOutAfterMs');
    expect(targets.chunkerPolynomial(target.id)).toBe(POLYNOMIAL);
    expect(repositoryConfig).toHaveBeenCalledTimes(1);
    expect(repositoryConfig).toHaveBeenCalledWith(service.access(target), expect.any(AbortSignal));
    // The shared check and the check of a run store it as well.
    const other = secondTarget();
    await service.checkShared(other.id);
    expect(targets.chunkerPolynomial(other.id)).toBe(POLYNOMIAL);
  });

  it('a check with a known polynomial does not ask again', async () => {
    const service = serviceWith();
    await service.check(target.id);
    await service.check(target.id);
    await service.check(target.id, undefined, { limit: 'runCheck' });
    expect(repositoryConfig).toHaveBeenCalledTimes(1);
    // A polynomial stored otherwise is not asked for either.
    const other = secondTarget();
    targets.setChunkerPolynomial(other.id, 'abc');
    await service.check(other.id);
    expect(repositoryConfig).toHaveBeenCalledTimes(1);
    expect(targets.chunkerPolynomial(other.id)).toBe('abc');
  });

  it('a failing repositoryConfig changes neither the answer nor the store', async () => {
    const failures: (() => Promise<never>)[] = [
      async () => { throw new ResticError('cat config', 'other', 1, ''); },
      async () => { throw new TypeError('kaputt'); },
      // Never answers: the check ends at its limit, still reachable, and without timedOutAfterMs.
      () => new Promise<never>(() => {}),
    ];
    let signal: AbortSignal | undefined;
    for (const failure of failures) {
      repositoryConfig.mockImplementationOnce((_repo, given) => {
        signal = given;
        return failure();
      });
      const health = await serviceWith({ limits: testLimits({ of: () => 1_000, fileAccessMs: 5_000 }) }).check(target.id);
      expect(health).toEqual(REACHED);
      expect(health).not.toHaveProperty('timedOutAfterMs');
      expect(targets.chunkerPolynomial(target.id)).toBeNull();
    }
    expect(signal?.aborted).toBe(true);
    // A polynomial that is no hex, or none at all: nothing stored, the answer stays.
    for (const chunkerPolynomial of ['XYZ', null]) {
      repositoryConfig.mockResolvedValueOnce({ id: REPO_ID, chunkerPolynomial });
      expect(await serviceWith().check(target.id)).toEqual(REACHED);
      expect(targets.chunkerPolynomial(target.id)).toBeNull();
    }
    // A stand-in for restic without the method (as in the older tests): the same answer.
    delete (restic as unknown as { repositoryConfig?: unknown }).repositoryConfig;
    expect(await serviceWith().check(target.id)).toEqual(REACHED);
    expect(targets.chunkerPolynomial(target.id)).toBeNull();
    expect(repositoryConfig).toHaveBeenCalledTimes(5);
  });

  it('the polynomial is not read when the check used more than half of its limit', async () => {
    // Wide margins, so that a busy machine changes nothing: more than half of the limit is used, and far from all of it.
    const limits = testLimits({ of: () => 2_000, fileAccessMs: 5_000 });
    // restic takes 1100 ms of the 2000 for the id: the check answers at once, the polynomial stays unknown.
    restic.repositoryId.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(REPO_ID), 1_100)));
    const health = await serviceWith({ limits }).check(target.id);
    expect(health).toEqual(REACHED);
    expect(health).not.toHaveProperty('timedOutAfterMs');
    expect(repositoryConfig).not.toHaveBeenCalled();
    expect(targets.chunkerPolynomial(target.id)).toBeNull();
    // A quicker check under the same limit reads and stores it.
    expect(await serviceWith({ limits }).check(target.id)).toEqual(REACHED);
    expect(repositoryConfig).toHaveBeenCalledTimes(1);
    expect(targets.chunkerPolynomial(target.id)).toBe(POLYNOMIAL);
  });

  it('a config with another id stores nothing', async () => {
    repositoryConfig.mockResolvedValue({ id: 'c'.repeat(64), chunkerPolynomial: POLYNOMIAL });
    expect(await serviceWith().check(target.id)).toMatchObject({ reachable: true });
    expect(repositoryConfig).toHaveBeenCalledTimes(1);
    expect(targets.chunkerPolynomial(target.id)).toBeNull();
  });

  it('an unreachable check does not ask', async () => {
    restic.repositoryId.mockResolvedValue('c'.repeat(64));
    expect(await serviceWith().check(target.id)).toMatchObject({ reachable: false });
    restic.repositoryId.mockImplementation(() => new Promise(() => {}));
    expect(await serviceWith({ limits: LIMITS_50 }).check(target.id)).toMatchObject({ reachable: false, timedOutAfterMs: 50 });
    expect(repositoryConfig).not.toHaveBeenCalled();
    expect(targets.chunkerPolynomial(target.id)).toBeNull();
  });
});

describe('OneDrive', () => {
  const ONEDRIVE = { name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 20 };
  const SETTINGS = { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' };
  const SPACE = { reachable: true, freeBytes: 820e9, totalBytes: 1e12 };
  const UNREACHABLE = { reachable: false, freeBytes: null, totalBytes: null };

  /** rclone's token, made up as the stand-in for Microsoft makes it: A<n> for the access, R<n> for the refresh token. */
  const tokenOf = (n: number): string =>
    JSON.stringify({ access_token: `A${n}`, token_type: 'Bearer', refresh_token: `R${n}`, expiry: '2026-12-02T13:00:00Z' });

  /** A config file of a OneDrive target with token n, as the app renders it. */
  const confOf = (n: number, drive: { driveId: string; driveType: 'personal' | 'business' } | null = { driveId: 'abc123', driveType: 'personal' }): string =>
    renderConfig({ [REMOTE]: { type: 'onedrive', token: tokenOf(n), ...(drive ?? {}) } });

  /** The token in the section [ziel] of a config file. */
  const tokenIn = (file: string): string | undefined => parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]?.token;

  /** A finished sign-in as OneDriveSignIns leaves it: its own file under secrets/tmp/<id>. */
  function signIn(n = 1, driveId = 'abc123', conf = confOf(n, { driveId, driveType: 'personal' })): SignedIn {
    const configFile = path.join(targetSecrets.tmpDir(randomUUID()), 'rclone.conf');
    writePrivateFile(configFile, conf);
    return { configFile, driveId, driveType: 'personal' };
  }

  /** A OneDrive target as addOneDrive leaves it, made without calling anything; its file holds token 0. */
  function oneDriveTarget(name = 'OneDrive', over: { repoId?: string; conf?: string; store?: TargetStore } = {}): Target {
    const id = randomUUID();
    const t = (over.store ?? targets).add({
      id, name, kind: 'onedrive', repoId: over.repoId ?? REPO_ID, settings: { ...SETTINGS, driveType: 'personal' },
      uploadLimitMbit: 20, signin: 'ok',
    });
    targetSecrets.write(id, 'rclone.conf', over.conf ?? confOf(0));
    return t;
  }

  /** The id of the target whose file rclone was given first. */
  const idOfFirstListing = (): string => path.basename(path.dirname(rclone.lsjson.mock.calls[0]![0]));

  /** Microsoft refused the sign-in, as rclone/client.ts names it. */
  const refusedSignIn = (): RcloneError =>
    new RcloneError('rclone about', 'signin_expired', 1, "couldn't fetch token: invalid_grant: maybe token expired?");

  describe('addOneDrive', () => {
    it('sets up a OneDrive target from a finished sign-in', async () => {
      const signedIn = signIn();
      const before = fs.readFileSync(signedIn.configFile);
      // The folder at OneDrive is looked at with the target's own file, which is already the sign-in's.
      const seen: Buffer[] = [];
      rclone.lsjson.mockImplementation(async (config) => {
        seen.push(fs.readFileSync(config));
        return null;
      });

      const target = await serviceWith().addOneDrive(ONEDRIVE, signedIn);
      const conf = targetSecrets.file(target.id, 'rclone.conf');
      expect(rclone.lsjson).toHaveBeenCalledTimes(1);
      expect(rclone.lsjson).toHaveBeenCalledWith(conf, 'Unraid-Backup', expect.any(AbortSignal));
      expect(seen[0]!.equals(before)).toBe(true);
      expect(rclone.mkdir).toHaveBeenCalledTimes(1);
      expect(rclone.mkdir).toHaveBeenCalledWith(conf, 'Unraid-Backup', expect.any(AbortSignal));
      expect(restic.init).toHaveBeenCalledTimes(1);
      const repo = restic.init.mock.calls[0]![0];
      expect(repo).toMatchObject({ location: 'rclone:ziel:Unraid-Backup', env: { RCLONE_CONFIG: conf }, limitUploadKib: 2441 });
      expect(restic.init.mock.calls[0]![2]).toEqual({});
      expect(restic.addKey).toHaveBeenCalledTimes(1);
      expect(restic.addKey).toHaveBeenCalledWith(repo, secrets.emergencyKeyFile(), expect.any(AbortSignal));

      expect(fs.readFileSync(conf).equals(before)).toBe(true);
      expect(target).toMatchObject({
        name: 'OneDrive', kind: 'onedrive', location: `onedrive:${target.id}`, repoId: 'b'.repeat(64), settings: SETTINGS,
        signin: 'ok', uploadLimitMbit: 20, chunkerFrom: null,
      });
      expect(targets.get(target.id)).toEqual(target);
      // The sign-in's file stays; the caller drops it.
      expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);
      expect(leftIn('targets')).toEqual([target.id]);
      // Nothing else of the Storage Box: no host key, no key, no password.
      for (const call of [scanHostKeys, rclone.obscure, rclone.cat, rclone.rcat, rclone.about]) expect(call).not.toHaveBeenCalled();
      expect(fs.readdirSync(targetSecrets.dir(target.id))).toEqual(['rclone.conf']);
    });

    it('keeps the token rclone renews while the target is set up', async () => {
      // rclone (also the one restic starts) writes a renewed access into the file it was given: the target's. The app
      // copies the sign-in's file once, before any call, and never writes over the renewal afterwards.
      rclone.lsjson.mockImplementation(async (config) => {
        fs.writeFileSync(config, withToken(fs.readFileSync(config, 'utf8'), tokenOf(5)));
        return null;
      });
      restic.init.mockImplementation(async (repo) => {
        const file = repo.env!.RCLONE_CONFIG!;
        fs.writeFileSync(file, withToken(fs.readFileSync(file, 'utf8'), tokenOf(6)));
        return 'b'.repeat(64);
      });
      const signedIn = signIn(1);
      const target = await serviceWith().addOneDrive(ONEDRIVE, signedIn);
      expect(tokenIn(targetSecrets.file(target.id, 'rclone.conf'))).toBe(tokenOf(6));
      expect(tokenIn(signedIn.configFile)).toBe(tokenOf(1));
    });

    it('takes over a folder that holds a target and refuses one with other things', async () => {
      rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
      restic.repositoryId.mockImplementation(async (repo) => {
        if (repo.passwordFile === secrets.emergencyKeyFile()) throw new ResticError('cat config', 'wrong_password', 12, '');
        return REPO_ID;
      });
      const target = await serviceWith().addOneDrive(ONEDRIVE, signIn());
      expect(target).toMatchObject({ kind: 'onedrive', repoId: REPO_ID, settings: SETTINGS, signin: 'ok' });
      expect(restic.repositoryId).toHaveBeenCalledWith(expect.objectContaining({ location: 'rclone:ziel:Unraid-Backup' }), expect.any(AbortSignal));
      expect(restic.init).not.toHaveBeenCalled();
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.addKey).toHaveBeenCalledTimes(1);

      rclone.lsjson.mockResolvedValueOnce([{ name: 'x.txt', isDir: false }]);
      const signedIn = signIn(2);
      const err = await serviceWith().addOneDrive({ ...ONEDRIVE, name: 'Zweites OneDrive' }, signedIn).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'target_not_empty' });
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).not.toHaveBeenCalled();
      expect(targets.list().map((t) => t.id)).toEqual([target.id]);
      expect(leftIn('targets')).toEqual([target.id]);
      expect(fs.existsSync(signedIn.configFile)).toBe(true);
    });

    it('keeps nothing of a set-up that failed, but the sign-in', async () => {
      restic.init.mockRejectedValue(new ResticError('init', 'other', 1, `Fatal: create repository failed: ${tokenOf(1)}`));
      const signedIn = signIn(1);
      const before = fs.readFileSync(signedIn.configFile);
      const err = await serviceWith().addOneDrive(ONEDRIVE, signedIn).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResticError);
      expect(err).toMatchObject({ kind: 'other', detail: '' });
      expect(JSON.stringify(err)).not.toContain('access_token');
      expect(targets.list()).toEqual([]);
      expect(fs.existsSync(targetSecrets.dir(idOfFirstListing()))).toBe(false);
      expect(leftIn('targets')).toEqual([]);
      expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);
    });

    it('stores only path, driveId and driveType for a OneDrive target', async () => {
      // Made up, long enough that no other text can hold them by chance: the two letters of a short stand-in turn up
      // now and then in the bytes of a database file (its write-ahead log carries random salts and checksums).
      const access = 'EwB-erfundener-Zugang-fuer-den-Test-1';
      const refresh = 'M.C-erfundener-Erneuerungsschluessel-1';
      const conf = renderConfig({
        [REMOTE]: {
          type: 'onedrive',
          token: JSON.stringify({ access_token: access, token_type: 'Bearer', refresh_token: refresh, expiry: '2026-12-02T13:00:00Z' }),
          driveId: 'abc123', driveType: 'personal',
        },
      });
      const lines: string[] = [];
      const target = await serviceWith({ log: (line) => lines.push(line) }).addOneDrive(ONEDRIVE, signIn(1, 'abc123', conf));
      const row = db.prepare('select settings, location from targets where id = ?').get(target.id) as { settings: string; location: string };
      expect(row.settings).toBe('{"path":"Unraid-Backup","driveId":"abc123","driveType":"personal"}');
      expect(row.location).toBe(`onedrive:${target.id}`);
      // What the database holds on disk, the write-ahead log included.
      const text = ['backup.db', 'backup.db-wal']
        .map((name) => path.join(configDir, name))
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file, 'latin1'))
        .join('\n');
      expect(text).toContain('abc123');
      for (const secret of ['access_token', 'refresh_token', access, refresh]) {
        expect(text).not.toContain(secret);
        expect(JSON.stringify(target)).not.toContain(secret);
        expect(lines.join('\n')).not.toContain(secret);
      }
      // The access lies in the target's file only.
      expect(targetSecrets.read(target.id, 'rclone.conf')).toContain(`"refresh_token":"${refresh}"`);
    });

    it('never answers a sentence of the Storage Box for OneDrive', async () => {
      // Their sentences speak of the server, its address, port and user (Spec E19).
      const text = `Failed to create file system: ${HANDSHAKE_DROPPED}: unable to authenticate; couldn't fetch token: invalid_grant:`;
      for (const kind of ['other', 'auth_failed', 'signin_expired'] as const) {
        rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', kind, 1, text));
        const err = await serviceWith().addOneDrive(ONEDRIVE, signIn()).catch((e: unknown) => e);
        expect(err, kind).toBeInstanceOf(TargetError);
        expect(err, kind).toMatchObject({ code: 'onedrive_unreachable' });

        rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', kind, 1, text));
        expect(await serviceWith().testOneDrive(signIn(), 'Unraid-Backup'), kind).toEqual({ ok: false, code: 'onedrive_unreachable' });
      }

      rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, text));
      await expect(serviceWith().addOneDrive(ONEDRIVE, signIn())).rejects.toMatchObject({ name: 'TargetError', code: 'onedrive_unreachable' });

      // A limit that strikes stays a limit: the error goes on without rclone's text, for the answer timed_out.
      for (const call of [rclone.lsjson, rclone.mkdir]) {
        call.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, text, 120_000));
        const timedOut = await serviceWith().addOneDrive(ONEDRIVE, signIn()).catch((e: unknown) => e);
        expect(timedOut).toBeInstanceOf(RcloneError);
        expect(timedOut).not.toBeInstanceOf(TargetError);
        expect(timedOut).toMatchObject({ kind: 'timed_out', detail: '', limitMs: 120_000 });
      }
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, text, 120_000));
      const tested = await serviceWith().testOneDrive(signIn(), 'Unraid-Backup').catch((e: unknown) => e);
      expect(tested).toBeInstanceOf(RcloneError);
      expect(tested).toMatchObject({ kind: 'timed_out', detail: '' });

      // A missing rclone says nothing about OneDrive: it goes on without its text, for the general answer.
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_installed', null, `spawn rclone ENOENT ${text}`));
      const missing = await serviceWith().addOneDrive(ONEDRIVE, signIn()).catch((e: unknown) => e);
      expect(missing).toBeInstanceOf(RcloneError);
      expect(missing).not.toBeInstanceOf(TargetError);
      expect(missing).toMatchObject({ kind: 'not_installed', detail: '' });
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_installed', null, `spawn rclone ENOENT ${text}`));
      const missingTest = await serviceWith().testOneDrive(signIn(), 'Unraid-Backup').catch((e: unknown) => e);
      expect(missingTest).toBeInstanceOf(RcloneError);
      expect(missingTest).not.toBeInstanceOf(TargetError);
      expect(missingTest).toMatchObject({ kind: 'not_installed', detail: '' });

      expect(restic.init).not.toHaveBeenCalled();
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);
    });

    it('refuses a folder that breaks the rule also when addOneDrive is called directly', async () => {
      // The rule keeps every write inside one folder of the owner's whole OneDrive: '' would reach the drive's root.
      for (const path of ['', '../x', 'a:b', '/']) {
        const signedIn = signIn();
        const before = fs.readFileSync(signedIn.configFile);
        const err = await serviceWith().addOneDrive({ ...ONEDRIVE, path }, signedIn).catch((e: unknown) => e);
        expect(err, path).toBeInstanceOf(TargetError);
        expect(err, path).toMatchObject({ code: 'invalid_input', field: 'path' });
        expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);
      }
      for (const call of [rclone.lsjson, rclone.mkdir, rclone.about, restic.init, restic.repositoryId, restic.addKey]) {
        expect(call).not.toHaveBeenCalled();
      }
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);

      // A folder that passes is stored as the rule cleans it.
      const target = await serviceWith().addOneDrive({ ...ONEDRIVE, path: '/Backups/Server/' }, signIn());
      expect(target.settings).toEqual({ path: 'Backups/Server', driveId: 'abc123', driveType: 'personal' });
      expect(rclone.lsjson).toHaveBeenCalledWith(targetSecrets.file(target.id, 'rclone.conf'), 'Backups/Server', expect.any(AbortSignal));
      expect(rclone.mkdir).toHaveBeenCalledWith(targetSecrets.file(target.id, 'rclone.conf'), 'Backups/Server', expect.any(AbortSignal));
      expect(restic.init.mock.calls[0]![0]).toMatchObject({ location: 'rclone:ziel:Backups/Server' });
    });

    it('takes the chunker from a OneDrive target for a new Storage Box', async () => {
      // No target on a path: the only reachable target, the OneDrive, gives its chunker (F5).
      const source = oneDriveTarget('OneDrive', { repoId: REPO_ID });
      const seen: { location: string; conf: string }[] = [];
      restic.init.mockImplementation(async (_repo, _signal, options) => {
        const from = options!.chunkerFrom!;
        seen.push({ location: from.location, conf: fs.readFileSync(from.env!.RCLONE_CONFIG!, 'utf8') });
        return newRepoId();
      });
      const { target } = await serviceWith().addRemote(BOX);
      expect(target.chunkerFrom).toBe(source.id);
      expect(seen[0]!.location).toBe('rclone:quelle:Unraid-Backup');
      expect(parseConfig(seen[0]!.conf)).toMatchObject({ quelle: { type: 'onedrive', token: tokenOf(0) }, ziel: { type: 'sftp' } });

      // And for a second OneDrive target.
      rclone.lsjson.mockResolvedValue(null);
      const second = await serviceWith().addOneDrive({ ...ONEDRIVE, name: 'Zweites OneDrive', path: 'Zweites' }, signIn(2));
      expect(second.chunkerFrom).toBe(source.id);
      expect(seen[1]!.location).toBe('rclone:quelle:Unraid-Backup');
      expect(parseConfig(seen[1]!.conf)).toMatchObject({ quelle: { token: tokenOf(0) }, ziel: { type: 'onedrive', token: tokenOf(2) } });
      expect(leftIn('tmp').length).toBe(1);
    });
  });

  describe('testOneDrive', () => {
    it('answers the test of a folder in OneDrive', async () => {
      const signedIn = signIn();
      const service = serviceWith();
      expect(await service.testOneDrive(signedIn, '')).toEqual({ ok: true, folder: 'new', freeBytes: 820e9, totalBytes: 1e12 });
      expect(rclone.lsjson).toHaveBeenCalledWith(signedIn.configFile, 'Unraid-Backup', expect.any(AbortSignal));
      expect(rclone.about).toHaveBeenCalledWith(signedIn.configFile, expect.any(AbortSignal));

      rclone.lsjson.mockResolvedValueOnce([]);
      expect(await service.testOneDrive(signedIn, '/Backups/Server/')).toEqual({ ok: true, folder: 'empty', freeBytes: 820e9, totalBytes: 1e12 });
      expect(rclone.lsjson).toHaveBeenLastCalledWith(signedIn.configFile, 'Backups/Server', expect.any(AbortSignal));
      rclone.lsjson.mockResolvedValueOnce([{ name: SKIP_MARKER, isDir: false }]);
      expect(await service.testOneDrive(signedIn, undefined)).toMatchObject({ ok: true, folder: 'empty' });
      rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }, { name: 'data', isDir: true }]);
      expect(await service.testOneDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: true, folder: 'target', freeBytes: 820e9, totalBytes: 1e12 });
      rclone.lsjson.mockResolvedValueOnce([{ name: 'a.txt', isDir: false }]);
      const aboutCalls = rclone.about.mock.calls.length;
      expect(await service.testOneDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: false, code: 'target_not_empty' });
      expect(rclone.about).toHaveBeenCalledTimes(aboutCalls);
      // Only the space fails: the folder is answered, without space.
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
      expect(await service.testOneDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });

      // A folder that may not be one is refused before rclone is asked.
      const listings = rclone.lsjson.mock.calls.length;
      await expect(service.testOneDrive(signedIn, 'a:b')).rejects.toMatchObject({ name: 'TargetError', code: 'invalid_input', field: 'path' });
      expect(rclone.lsjson).toHaveBeenCalledTimes(listings);

      // A test makes nothing and stores nothing.
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).not.toHaveBeenCalled();
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);
    });
  });

  describe('access', () => {
    it("gives restic the target's own config file for OneDrive", () => {
      const t = oneDriveTarget();
      expect(serviceWith().access(t)).toEqual({
        location: 'rclone:ziel:Unraid-Backup',
        passwordFile: secrets.backupPasswordFile(),
        env: { RCLONE_CONFIG: targetSecrets.file(t.id, 'rclone.conf'), RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') },
        options: rcloneOptions('/usr/local/bin/rclone'),
        limitUploadKib: 2441,
      });
      // Settings that are not those of OneDrive: no access.
      const broken = targets.add({ name: 'Kaputt', kind: 'onedrive', repoId: newRepoId(), settings: { ...settingsOf(BOX) } });
      expect(() => serviceWith().access(broken)).toThrow(TypeError);
    });
  });

  describe('check', () => {
    it('checks a OneDrive target by rclone first, then by restic', async () => {
      const t = oneDriveTarget();
      const order: string[] = [];
      rclone.about.mockImplementation(async () => {
        order.push('about');
        return { totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 };
      });
      restic.repositoryId.mockImplementation(async () => {
        order.push('repositoryId');
        return REPO_ID;
      });
      const setSpace = vi.spyOn(targets, 'setSpace');
      const setSignin = vi.spyOn(targets, 'setSignin');
      expect(await serviceWith().check(t.id)).toEqual(SPACE);
      expect(order).toEqual(['about', 'repositoryId']);
      expect(rclone.about).toHaveBeenCalledWith(targetSecrets.file(t.id, 'rclone.conf'), expect.any(AbortSignal));
      expect(restic.repositoryId).toHaveBeenCalledWith(
        expect.objectContaining({ location: 'rclone:ziel:Unraid-Backup', env: expect.objectContaining({ RCLONE_CONFIG: targetSecrets.file(t.id, 'rclone.conf') }) }),
        expect.any(AbortSignal),
      );
      expect(setSpace).toHaveBeenCalledWith(t.id, { freeBytes: 820e9, totalBytes: 1e12 }, expect.any(String));
      // It was 'ok' already, and is stored again after every good about (F56).
      expect(setSignin).toHaveBeenCalledWith(t.id, 'ok');

      // Another target in the folder, or restic fails: not reachable, without a problem, whatever restic's text says.
      restic.repositoryId.mockResolvedValueOnce('f'.repeat(64));
      expect(await serviceWith().check(t.id)).toEqual(UNREACHABLE);
      restic.repositoryId.mockRejectedValueOnce(
        new ResticError('cat config', 'other', 1, "rclone: couldn't fetch token: invalid_grant: unable to authenticate knownhosts: key mismatch"),
      );
      expect(await serviceWith().check(t.id)).toEqual(UNREACHABLE);
      expect(targets.get(t.id)!.signin).toBe('ok');

      // about fails another way: not reachable, and restic is not asked after it.
      order.length = 0;
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'dial tcp: lookup graph.microsoft.com: no such host'));
      expect(await serviceWith().check(t.id)).toEqual(UNREACHABLE);
      expect(order).toEqual([]);

      // A target whose sign-in was never checked gets 'ok' from its first check that reaches Microsoft.
      db.prepare('update targets set signin = null where id = ?').run(t.id);
      expect(await serviceWith().check(t.id)).toEqual(SPACE);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it('stores ok after every good about, also when an older check stored expired meanwhile', async () => {
      const t = oneDriveTarget();
      expect(t.signin).toBe('ok');
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      rclone.about.mockImplementationOnce(async () => {
        await gate;
        return { totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 };
      });
      // Check A has read 'ok' and waits at about.
      const checkA = serviceWith().check(t.id);
      await vi.waitFor(() => expect(rclone.about).toHaveBeenCalledTimes(1));
      // Meanwhile an older check ends with its two refusals.
      targets.setSignin(t.id, 'expired');
      open();
      expect(await checkA).toEqual(SPACE);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it('marks the sign-in expired only when Microsoft refuses it twice in a row', async () => {
      const t = oneDriveTarget();
      const service = serviceWith();

      // Refused once, then taken: reachable, still 'ok'.
      rclone.about.mockRejectedValueOnce(refusedSignIn());
      expect(await service.check(t.id)).toEqual(SPACE);
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(targets.get(t.id)!.signin).toBe('ok');

      // Refused, then failed for another reason: not two refusals in a row.
      rclone.about.mockClear();
      restic.repositoryId.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('ok');

      // Refused twice in a row: expired, and restic is never asked.
      rclone.about.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(refusedSignIn());
      expect(await service.check(t.id)).toEqual({ ...UNREACHABLE, problem: 'signin_expired' });
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('expired');

      // Taken again: 'ok'.
      expect(await service.check(t.id)).toEqual(SPACE);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it('takes a limit that strikes after a refusal as timed out, never as expired', async () => {
      const t = oneDriveTarget();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockImplementationOnce(() => new Promise(() => {}));
      expect(await serviceWith({ limits: LIMITS_50 }).check(t.id)).toEqual({ ...UNREACHABLE, timedOutAfterMs: 50 });
      expect(targets.get(t.id)!.signin).toBe('ok');
      expect(restic.repositoryId).not.toHaveBeenCalled();
    });

    it('tells a refused client apart and logs only its name, once per change', async () => {
      const t = oneDriveTarget('OneDrive');
      const lines: string[] = [];
      const service = serviceWith({ log: (line) => lines.push(line) });
      const refusedClient = (name: string): RcloneError => new RcloneError(
        'rclone about', 'other', 1,
        `Failed to create file system for "ziel:": couldn't fetch token: ${name}: maybe token expired? - try refreshing with "rclone config reconnect ziel:"`,
      );
      const line = (name: string): string => `Pr\u00fcfung von \u201eOneDrive\u201c: Microsoft lehnt den Zugang von rclone ab (${name})`;

      rclone.about.mockRejectedValueOnce(refusedClient('invalid_client'));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('ok');
      expect(lines).toEqual([line('invalid_client')]);

      rclone.about.mockRejectedValueOnce(refusedClient('invalid_client')).mockRejectedValueOnce(refusedClient('invalid_client'));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(lines).toEqual([line('invalid_client')]);

      rclone.about.mockRejectedValueOnce(refusedClient('temporarily_unavailable'));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(lines).toEqual([line('invalid_client'), line('temporarily_unavailable')]);

      // A failure without such a name changes nothing; a check that reaches Microsoft forgets the name.
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'dial tcp: no such host'));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(await service.check(t.id)).toEqual(SPACE);
      expect(lines).toHaveLength(2);
      rclone.about.mockRejectedValueOnce(refusedClient('temporarily_unavailable'));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(lines).toEqual([line('invalid_client'), line('temporarily_unavailable'), line('temporarily_unavailable')]);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });
  });

  describe('reSignIn', () => {
    it('writes only the token line at a new sign-in', async () => {
      const t = oneDriveTarget('OneDrive', { conf: confOf(0) });
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const before = fs.readFileSync(file, 'utf8').split('\n');
      expect(parseConfig(before.join('\n')).ziel).toMatchObject({ drive_id: 'abc123', token: tokenOf(0) });
      // The sign-in's file differs in more than the token: only its token may come over.
      const signedIn = signIn(9, 'abc123', confOf(9, null));
      let seen: string | null = null;
      rclone.about.mockImplementation(async (config) => {
        seen = fs.readFileSync(config, 'utf8');
        // rclone renews the access during the check, in the target's file: the app does not write over it afterwards.
        fs.writeFileSync(config, withToken(seen, tokenOf(10)));
        return { totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 };
      });

      expect(await serviceWith().reSignIn(t.id, signedIn)).toEqual(SPACE);
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(rclone.about).toHaveBeenCalledWith(file, expect.any(AbortSignal));
      expect(restic.repositoryId).toHaveBeenCalledTimes(1);
      const written = seen!.split('\n');
      expect(written).toHaveLength(before.length);
      const tokenLine = before.findIndex((l) => l.startsWith('token = '));
      expect(written.flatMap((l, i) => (l === before[i] ? [] : [i]))).toEqual([tokenLine]);
      expect(written[tokenLine]).toBe(`token = ${tokenOf(9)}`);
      expect(tokenIn(file)).toBe(tokenOf(10));
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it.skipIf(process.platform === 'win32')("writes the target's file 0600 at a new sign-in (Linux only: Windows has no mode bits)", async () => {
      const t = oneDriveTarget();
      const file = targetSecrets.file(t.id, 'rclone.conf');
      fs.chmodSync(file, 0o644);
      await serviceWith().reSignIn(t.id, signIn(9));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      // Written anew, too (F19).
      fs.rmSync(file);
      await serviceWith().reSignIn(t.id, signIn(8));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it('refuses a new sign-in into another account and writes nothing', async () => {
      const t = oneDriveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const before = fs.readFileSync(file);
      const err = await serviceWith().reSignIn(t.id, signIn(9, 'other')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'signin_other_account' });
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(rclone.about).not.toHaveBeenCalled();
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('expired');

      // Also when the target's file is missing: nothing is written.
      fs.rmSync(file);
      await expect(serviceWith().reSignIn(t.id, signIn(9, 'other'))).rejects.toMatchObject({ code: 'signin_other_account' });
      expect(fs.existsSync(file)).toBe(false);

      // An unknown target, and one that is no OneDrive.
      await expect(serviceWith().reSignIn(randomUUID(), signIn(9))).rejects.toMatchObject({ code: 'not_found' });
      const box = remoteTarget('Storage Box');
      const boxFile = fs.readFileSync(targetSecrets.file(box.id, 'rclone.conf'));
      await expect(serviceWith().reSignIn(box.id, signIn(9))).rejects.toMatchObject({ code: 'invalid_input' });
      expect(fs.readFileSync(targetSecrets.file(box.id, 'rclone.conf')).equals(boxFile)).toBe(true);
    });

    it("writes the target's file anew at a new sign-in when it is missing", async () => {
      // rclone ended between its two renames (F19): the file is gone. It is written from the sign-in and the stored
      // settings, never from an old copy.
      const t = oneDriveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      fs.rmSync(file);
      const health = await serviceWith().reSignIn(t.id, signIn(9, 'abc123', confOf(9, null)));
      expect(fs.readFileSync(file, 'utf8')).toBe(
        renderConfig({ [REMOTE]: { type: 'onedrive', token: tokenOf(9), driveId: 'abc123', driveType: 'personal' } }),
      );
      expect(health).toEqual(SPACE);
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it('takes an expired sign-in for ok once the new access is written, when the check after it cannot reach Microsoft', async () => {
      // Nobody refused the new access: a check that fails another way leaves no stale 'expired' behind.
      const t = oneDriveTarget();
      targets.setSignin(t.id, 'expired');
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'dial tcp: lookup graph.microsoft.com: no such host'));
      const health = await serviceWith().reSignIn(t.id, signIn(9));
      expect(health).toEqual(UNREACHABLE);
      expect(health.problem).toBeUndefined();
      expect(tokenIn(targetSecrets.file(t.id, 'rclone.conf'))).toBe(tokenOf(9));
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it('marks the sign-in expired again when Microsoft refuses the new access twice in the check after it', async () => {
      const t = oneDriveTarget();
      targets.setSignin(t.id, 'expired');
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(refusedSignIn());
      const health = await serviceWith().reSignIn(t.id, signIn(9));
      expect(health).toEqual({ ...UNREACHABLE, problem: 'signin_expired' });
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('expired');
    });
  });
});

describe('Google Drive', () => {
  const GDRIVE = { name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: 20 };
  const SPACE = { reachable: true, freeBytes: 820e9, totalBytes: 1e12 };
  const UNREACHABLE = { reachable: false, freeBytes: null, totalBytes: null };
  /** Made up, shaped like Google's but shorter on purpose: a second secret of the same client, and a second client. */
  const OTHER_SECRET = 'GOCSPX-MadeUp-Secret-0006';
  const OTHER_CLIENT_ID = '210987654321-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com';
  /** A proxy and a certificate as only a test gives them (Spec G20). */
  const NETWORK = { httpsProxy: 'http://127.0.0.1:3128', caFile: path.join(os.tmpdir(), 'test-ca.pem') };

  /** rclone's token, made up as the stand-in for Google makes it: A<n> for the access, R<n> for the refresh token. */
  const tokenOf = (n: number): string =>
    JSON.stringify({ access_token: `A${n}`, token_type: 'Bearer', refresh_token: `R${n}`, expiry: '2026-12-03T13:00:00Z' });

  /** A config file of a Google Drive target with token n, as the app renders it. */
  const confOf = (n: number, clientSecret = TEST_CLIENT.clientSecret, clientId = TEST_CLIENT.clientId): string =>
    renderConfig({ [REMOTE]: { type: 'drive', clientId, clientSecret, token: tokenOf(n) } });

  /** The token in the section [ziel] of a config file. */
  const tokenIn = (file: string): string | undefined => parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]?.token;

  /** A finished sign-in at Google as GoogleSignIns leaves it: its own file under secrets/tmp/<id>. */
  function signIn(n = 1, conf = confOf(n)): GoogleSignedIn {
    const configFile = path.join(targetSecrets.tmpDir(randomUUID()), 'rclone.conf');
    writePrivateFile(configFile, conf);
    return { configFile };
  }

  /** A Google Drive target as addGoogleDrive leaves it, made without calling anything; its file holds token 0. */
  function driveTarget(name = 'Google Drive', over: { repoId?: string; conf?: string; path?: string } = {}): Target {
    const id = randomUUID();
    const t = targets.add({
      id, name, kind: 'gdrive', repoId: over.repoId ?? REPO_ID, settings: { path: over.path ?? 'Unraid-Backup' }, uploadLimitMbit: 20,
      signin: 'ok',
    });
    targetSecrets.write(id, 'rclone.conf', over.conf ?? confOf(0));
    return t;
  }

  /** A OneDrive target as addOneDrive leaves it, made without calling anything. */
  function oneDriveTarget(name = 'OneDrive'): Target {
    const id = randomUUID();
    const t = targets.add({
      id, name, kind: 'onedrive', repoId: newRepoId(), settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
      uploadLimitMbit: 20, signin: 'ok',
    });
    targetSecrets.write(id, 'rclone.conf', renderConfig({ [REMOTE]: { type: 'onedrive', token: tokenOf(0), driveId: 'abc123', driveType: 'personal' } }));
    return t;
  }

  /** restic finds in each target's folder the id that target keeps, by the config file it is given. */
  function idsAtTheirPlaces(...all: Target[]): void {
    restic.repositoryId.mockImplementation(async (repo) => {
      const found = all.find((t) => targetSecrets.file(t.id, 'rclone.conf') === repo.env?.RCLONE_CONFIG);
      return found?.repoId ?? 'f'.repeat(64);
    });
  }

  /** The root of "Meine Ablage" with `count` folders of the name, beside a folder and a file of other names. */
  const rootWith = (count: number, name = 'Unraid-Backup'): RemoteEntry[] => [
    { name: 'Fotos', isDir: true }, ...Array.from({ length: count }, () => ({ name, isDir: true })), { name: 'notiz.txt', isDir: false },
  ];

  /** lsjson answering `root` for the root and `inside` for any folder. */
  function listing(root: RemoteEntry[] | null, inside: RemoteEntry[] | null = []): void {
    rclone.lsjson.mockImplementation(async (_config, remotePath) => (remotePath === '' ? root : inside));
  }

  // rclone 1.76.0's words against the stand-in for Google (probe P1).
  const DELETED_CLIENT = 'Failed to create file system for "ziel:": couldn\'t find root directory ID: Get "https://www.googleapis.com/drive/v3/files/root?alt=json&fields=id&prettyPrint=false&supportsAllDrives=true": couldn\'t fetch token: deleted_client: maybe token expired? - try refreshing with "rclone config reconnect ziel:"';
  const API_DISABLED = 'Failed to create file system for "ziel:": couldn\'t find root directory ID: googleapi: Error 403: Google Drive API has not been used in project 123456789012 before or it is disabled., accessNotConfigured';
  const REVOKED = 'Failed to create file system for "ziel:": couldn\'t find root directory ID: googleapi: Error 401: Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential., authError';

  /** Google refused the sign-in, as rclone/client.ts names it. */
  const refusedSignIn = (): RcloneError => new RcloneError('rclone about', 'signin_expired', 1, REVOKED);
  /** Google refused the app's client or its API: rclone/client.ts gives kind other. */
  const refusedClient = (text: string, command = 'rclone about'): RcloneError => new RcloneError(command, 'other', 1, text);

  const googleLine = (name: string): string => `Pr\u00fcfung von \u201eGoogle Drive\u201c: Google lehnt den Zugang der App ab (${name})`;

  describe('addGoogleDrive', () => {
    it('sets up a Google Drive target from a finished sign-in', async () => {
      const signedIn = signIn();
      const before = fs.readFileSync(signedIn.configFile);
      // The root of the Drive is looked at with the target's own file, which is already the sign-in's.
      const seen: Buffer[] = [];
      rclone.lsjson.mockImplementation(async (config) => {
        seen.push(fs.readFileSync(config));
        return [];
      });

      const target = await serviceWith().addGoogleDrive(GDRIVE, signedIn);
      const conf = targetSecrets.file(target.id, 'rclone.conf');
      expect(rclone.lsjson).toHaveBeenCalledTimes(1);
      expect(rclone.lsjson).toHaveBeenCalledWith(conf, '', expect.any(AbortSignal));
      expect(seen[0]!.equals(before)).toBe(true);
      expect(rclone.mkdir).toHaveBeenCalledTimes(1);
      expect(rclone.mkdir).toHaveBeenCalledWith(conf, 'Unraid-Backup', expect.any(AbortSignal));
      expect(restic.init).toHaveBeenCalledTimes(1);
      const repo = restic.init.mock.calls[0]![0];
      expect(repo).toEqual({
        location: 'rclone:ziel:Unraid-Backup', passwordFile: secrets.backupPasswordFile(),
        env: { RCLONE_CONFIG: conf, RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') },
        options: rcloneOptions('/usr/local/bin/rclone'), limitUploadKib: 2441,
      });
      expect(restic.init.mock.calls[0]![2]).toEqual({});
      expect(restic.addKey).toHaveBeenCalledTimes(1);
      expect(restic.addKey).toHaveBeenCalledWith(repo, secrets.emergencyKeyFile(), expect.any(AbortSignal));

      // The target's file is the sign-in's, byte for byte.
      expect(fs.readFileSync(conf).equals(before)).toBe(true);
      expect(target).toMatchObject({
        name: 'Google Drive', kind: 'gdrive', location: `gdrive:${target.id}`, repoId: 'b'.repeat(64), signin: 'ok', uploadLimitMbit: 20,
        chunkerFrom: null,
      });
      expect(target.settings).toEqual({ path: 'Unraid-Backup' });
      expect(targets.get(target.id)).toEqual(target);
      // The sign-in's file stays; the caller drops it.
      expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);
      expect(leftIn('targets')).toEqual([target.id]);
      for (const call of [scanHostKeys, rclone.obscure, rclone.cat, rclone.rcat, rclone.about]) expect(call).not.toHaveBeenCalled();
      expect(fs.readdirSync(targetSecrets.dir(target.id))).toEqual(['rclone.conf']);
    });

    it('keeps the access rclone renews while a Google Drive target is set up', async () => {
      // rclone (also the one restic starts) writes a renewed access into the file it was given: the target's. The app
      // copies the sign-in's file once, before any call, and never writes over a renewal afterwards.
      const renew = (file: string, n: number): void => fs.writeFileSync(file, withToken(fs.readFileSync(file, 'utf8'), tokenOf(n)));
      rclone.lsjson.mockImplementation(async (config) => {
        renew(config, 5);
        return [];
      });
      rclone.mkdir.mockImplementation(async (config) => renew(config, 6));
      restic.init.mockImplementation(async (repo) => {
        renew(repo.env!.RCLONE_CONFIG!, 7);
        return 'b'.repeat(64);
      });
      restic.addKey.mockImplementation(async (repo) => renew(repo.env!.RCLONE_CONFIG!, 8));
      const signedIn = signIn(1);
      const target = await serviceWith().addGoogleDrive(GDRIVE, signedIn);
      const file = targetSecrets.file(target.id, 'rclone.conf');
      expect(tokenIn(file)).toBe(tokenOf(8));
      expect(fs.readFileSync(file, 'utf8')).toBe(withToken(confOf(1), tokenOf(8)));
      expect(tokenIn(signedIn.configFile)).toBe(tokenOf(1));
    });

    it('finds the folder by its name in the root, and takes over or refuses what it holds', async () => {
      // A file of the name and a folder that differs in case are not the folder.
      const root: RemoteEntry[] = [
        { name: 'Unraid-Backup', isDir: false }, { name: 'unraid-backup', isDir: true }, ...rootWith(1), { name: 'Leer', isDir: true },
      ];
      listing(root, [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }, { name: 'data', isDir: true }]);
      restic.repositoryId.mockImplementation(async (repo) => {
        if (repo.passwordFile === secrets.emergencyKeyFile()) throw new ResticError('cat config', 'wrong_password', 12, '');
        return REPO_ID;
      });
      const taken = await serviceWith().addGoogleDrive(GDRIVE, signIn());
      const conf = targetSecrets.file(taken.id, 'rclone.conf');
      expect(rclone.lsjson.mock.calls.map((args) => [args[0], args[1]])).toEqual([[conf, ''], [conf, 'Unraid-Backup']]);
      expect(taken).toMatchObject({ kind: 'gdrive', repoId: REPO_ID, signin: 'ok' });
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).not.toHaveBeenCalled();
      expect(restic.addKey).toHaveBeenCalledTimes(1);

      // A folder that is there and empty: no second folder, a new target in it.
      listing(root, [{ name: SKIP_MARKER, isDir: false }]);
      const empty = await serviceWith().addGoogleDrive({ ...GDRIVE, name: 'Leere Ablage', path: 'Leer' }, signIn(2));
      expect(empty.settings).toEqual({ path: 'Leer' });
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).toHaveBeenCalledTimes(1);

      // A folder with other things in it.
      listing(root, [{ name: 'x.txt', isDir: false }]);
      const signedIn = signIn(3);
      await expect(serviceWith().addGoogleDrive({ ...GDRIVE, name: 'Dritte', path: 'Leer' }, signedIn))
        .rejects.toMatchObject({ name: 'TargetError', code: 'target_not_empty' });
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).toHaveBeenCalledTimes(1);
      expect(targets.list().map((t) => t.id)).toEqual([taken.id, empty.id]);
      expect(leftIn('targets').sort()).toEqual([taken.id, empty.id].sort());
      expect(fs.existsSync(signedIn.configFile)).toBe(true);
    });

    it('refuses two folders of the same name', async () => {
      // Drive allows two folders of one name; rclone would take the first Google lists and show it empty (Spec G9).
      listing(rootWith(2));
      const signedIn = signIn();
      const before = fs.readFileSync(signedIn.configFile);
      const err = await serviceWith().addGoogleDrive(GDRIVE, signedIn).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'gdrive_folder_twice' });
      expect(await serviceWith().testGoogleDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: false, code: 'gdrive_folder_twice' });
      expect(rclone.lsjson.mock.calls.map((args) => args[1])).toEqual(['', '']);
      expect(rclone.mkdir).not.toHaveBeenCalled();
      for (const call of [rclone.about, restic.init, restic.repositoryId, restic.addKey]) expect(call).not.toHaveBeenCalled();
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);
      expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);

      // And a new sign-in that sees the folder twice: nothing written.
      const t = driveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const fileBefore = fs.readFileSync(file);
      await expect(serviceWith().reSignInGoogle(t.id, signIn(9))).rejects.toMatchObject({ name: 'TargetError', code: 'gdrive_folder_twice' });
      expect(fs.readFileSync(file).equals(fileBefore)).toBe(true);
      expect(targets.get(t.id)!.signin).toBe('expired');
      expect(rclone.about).not.toHaveBeenCalled();
    });

    it('stores only path for a Google Drive target', async () => {
      // Made up, long enough that no other text can hold them by chance.
      const access = 'gd-erfundener-Zugang-fuer-den-Test-1';
      const refresh = 'gd-erfundener-Erneuerungsschluessel-1';
      const conf = renderConfig({
        [REMOTE]: {
          type: 'drive', clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret,
          token: JSON.stringify({ access_token: access, token_type: 'Bearer', refresh_token: refresh, expiry: '2026-12-03T13:00:00Z' }),
        },
      });
      listing([]);
      const lines: string[] = [];
      const target = await serviceWith({ log: (line) => lines.push(line) }).addGoogleDrive(GDRIVE, signIn(1, conf));
      const row = db.prepare('select settings, location from targets where id = ?').get(target.id) as { settings: string; location: string };
      expect(row.settings).toBe('{"path":"Unraid-Backup"}');
      expect(row.location).toBe(`gdrive:${target.id}`);
      // What the database holds on disk, the write-ahead log included.
      const text = ['backup.db', 'backup.db-wal']
        .map((name) => path.join(configDir, name))
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file, 'latin1'))
        .join('\n');
      expect(text).toContain('Unraid-Backup');
      for (const secret of ['access_token', 'refresh_token', access, refresh, TEST_CLIENT.clientSecret]) {
        expect(text).not.toContain(secret);
        expect(JSON.stringify(target)).not.toContain(secret);
        expect(lines.join('\n')).not.toContain(secret);
      }
      // The access and the client secret lie in the target's file only.
      expect(targetSecrets.read(target.id, 'rclone.conf')).toBe(conf);
    });

    it('never answers a sentence of the Storage Box or of OneDrive for Google Drive', async () => {
      // Their sentences speak of a server, its address and user, or of Microsoft (Spec G22).
      const foreign = ['remote_unreachable', 'target_auth_failed', 'target_host_key_changed', 'target_not_writable', 'onedrive_unreachable',
        'signin_other_account'];
      const answered: string[] = [];
      const text = `Failed to create file system: ${HANDSHAKE_DROPPED}: unable to authenticate; knownhosts: key mismatch; couldn't fetch token: invalid_grant:`;
      for (const kind of ['other', 'auth_failed', 'signin_expired', 'host_key_changed', 'cancelled'] as const) {
        rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', kind, 1, text));
        const err = await serviceWith().addGoogleDrive(GDRIVE, signIn()).catch((e: unknown) => e);
        expect(err, kind).toBeInstanceOf(TargetError);
        expect(err, kind).toMatchObject({ code: 'gdrive_unreachable' });
        answered.push((err as TargetError).code);

        rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', kind, 1, text));
        const tested = await serviceWith().testGoogleDrive(signIn(), 'Unraid-Backup');
        expect(tested, kind).toEqual({ ok: false, code: 'gdrive_unreachable' });
        if (!tested.ok) answered.push(tested.code);
      }

      // The folder made, or the folder listed, fails.
      rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, text));
      await expect(serviceWith().addGoogleDrive(GDRIVE, signIn())).rejects.toMatchObject({ name: 'TargetError', code: 'gdrive_unreachable' });
      listing(rootWith(1));
      rclone.lsjson.mockImplementation(async (_config, remotePath) => {
        if (remotePath === '') return rootWith(1);
        throw new RcloneError('rclone lsjson', 'other', 1, text);
      });
      await expect(serviceWith().addGoogleDrive(GDRIVE, signIn())).rejects.toMatchObject({ name: 'TargetError', code: 'gdrive_unreachable' });
      expect(await serviceWith().testGoogleDrive(signIn(), 'Unraid-Backup')).toEqual({ ok: false, code: 'gdrive_unreachable' });
      rclone.lsjson.mockReset();
      rclone.lsjson.mockResolvedValue([]);

      // A limit that strikes stays a limit: the error goes on without rclone's text, for the answer timed_out.
      for (const call of [rclone.lsjson, rclone.mkdir]) {
        call.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, text, 120_000));
        const timedOut = await serviceWith().addGoogleDrive(GDRIVE, signIn()).catch((e: unknown) => e);
        expect(timedOut).toBeInstanceOf(RcloneError);
        expect(timedOut).not.toBeInstanceOf(TargetError);
        expect(timedOut).toMatchObject({ kind: 'timed_out', detail: '', limitMs: 120_000 });
      }
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, text, 120_000));
      const tested = await serviceWith().testGoogleDrive(signIn(), 'Unraid-Backup').catch((e: unknown) => e);
      expect(tested).toBeInstanceOf(RcloneError);
      expect(tested).toMatchObject({ kind: 'timed_out', detail: '' });

      // A missing rclone says nothing about Google: it goes on without its text, for the general answer.
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_installed', null, `spawn rclone ENOENT ${text}`));
      const missing = await serviceWith().addGoogleDrive(GDRIVE, signIn()).catch((e: unknown) => e);
      expect(missing).toBeInstanceOf(RcloneError);
      expect(missing).not.toBeInstanceOf(TargetError);
      expect(missing).toMatchObject({ kind: 'not_installed', detail: '' });

      // The Drive API switched off: the client's answer, never "not reachable" (F9).
      rclone.lsjson.mockRejectedValueOnce(refusedClient(API_DISABLED, 'rclone lsjson'));
      const refused = await serviceWith().addGoogleDrive(GDRIVE, signIn()).catch((e: unknown) => e);
      expect(refused).toMatchObject({ name: 'TargetError', code: 'gdrive_client_refused' });
      answered.push((refused as TargetError).code);

      for (const code of answered) expect(foreign).not.toContain(code);
      expect(restic.init).not.toHaveBeenCalled();
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);
    });

    it('answers gdrive_client_refused when Google refuses the client at set-up, test and a new sign-in', async () => {
      const t = driveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const before = fs.readFileSync(file);
      for (const text of [DELETED_CLIENT, API_DISABLED]) {
        rclone.lsjson.mockRejectedValueOnce(refusedClient(text, 'rclone lsjson'));
        const err = await serviceWith().addGoogleDrive({ ...GDRIVE, name: 'Neue Ablage' }, signIn()).catch((e: unknown) => e);
        expect(err, text).toBeInstanceOf(TargetError);
        expect(err, text).toMatchObject({ code: 'gdrive_client_refused' });
        expect((err as Error).message).toBe('gdrive_client_refused');

        rclone.lsjson.mockRejectedValueOnce(refusedClient(text, 'rclone lsjson'));
        expect(await serviceWith().testGoogleDrive(signIn(), 'Unraid-Backup'), text).toEqual({ ok: false, code: 'gdrive_client_refused' });

        rclone.lsjson.mockRejectedValueOnce(refusedClient(text, 'rclone lsjson'));
        await expect(serviceWith().reSignInGoogle(t.id, signIn(9)), text)
          .rejects.toMatchObject({ name: 'TargetError', code: 'gdrive_client_refused' });
      }
      // Nothing written: no target, no folder, the target's file and its state as they were.
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(targets.get(t.id)!.signin).toBe('expired');
      expect(targets.list().map((x) => x.id)).toEqual([t.id]);
      expect(leftIn('targets')).toEqual([t.id]);
      for (const call of [rclone.mkdir, rclone.about, restic.init, restic.repositoryId, restic.addKey]) expect(call).not.toHaveBeenCalled();
    });

    it("writes a renewed access back into the files of Google Drive targets after an init with a chunker", async () => {
      const source = driveTarget('Alte Ablage', { repoId: REPO_ID });
      const sourceFile = targetSecrets.file(source.id, 'rclone.conf');
      const seen: { ziel: RepoAccess; quelle: RepoAccess; merged: string }[] = [];
      restic.init.mockImplementation(async (repo, _signal, options) => {
        const file = repo.env!.RCLONE_CONFIG!;
        const merged = fs.readFileSync(file, 'utf8');
        seen.push({ ziel: repo, quelle: options!.chunkerFrom!, merged });
        // restic's rclone renews both accesses in the merged file.
        fs.writeFileSync(file, merged.replace(tokenOf(0), tokenOf(5)).replace(tokenOf(1), tokenOf(6)));
        return newRepoId();
      });
      listing([]);
      const signedIn = signIn(1);
      const target = await serviceWith({ network: NETWORK }).addGoogleDrive({ ...GDRIVE, name: 'Neue Ablage', path: 'Neu' }, signedIn);
      expect(target.chunkerFrom).toBe(source.id);
      const [first] = seen;
      expect(parseConfig(first!.merged)).toMatchObject({ quelle: { type: 'drive', token: tokenOf(0) }, ziel: { type: 'drive', token: tokenOf(1) } });
      expect(first!.quelle.location).toBe('rclone:quelle:Unraid-Backup');
      expect(first!.ziel.location).toBe('rclone:ziel:Neu');
      // The merged file goes with the network of the test as well (F33).
      const env = {
        RCLONE_CONFIG: first!.ziel.env!.RCLONE_CONFIG, RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone'),
        HTTPS_PROXY: NETWORK.httpsProxy, RCLONE_CA_CERT: NETWORK.caFile,
      };
      expect(first!.ziel.env).toEqual(env);
      expect(first!.quelle.env).toEqual(env);
      // Only the token comes back, into each file; every other line stays.
      expect(fs.readFileSync(sourceFile, 'utf8')).toBe(confOf(5));
      expect(fs.readFileSync(targetSecrets.file(target.id, 'rclone.conf'), 'utf8')).toBe(withToken(confOf(1), tokenOf(6)));
      expect(tokenIn(signedIn.configFile)).toBe(tokenOf(1));
      // The merged file is gone; the sign-in's folder is the caller's.
      expect(leftIn('tmp')).toEqual([path.basename(path.dirname(signedIn.configFile))]);
    });
  });

  describe('testGoogleDrive', () => {
    it('answers the test of a folder in Google Drive', async () => {
      const signedIn = signIn();
      const service = serviceWith();
      listing(rootWith(0));
      expect(await service.testGoogleDrive(signedIn, '')).toEqual({ ok: true, folder: 'new', freeBytes: 820e9, totalBytes: 1e12 });
      expect(rclone.lsjson.mock.calls).toEqual([[signedIn.configFile, '', expect.any(AbortSignal)]]);
      // The space with two arguments: the quick flag is for the check of a target only.
      expect(rclone.about.mock.calls).toHaveLength(1);
      expect(rclone.about.mock.calls[0]).toHaveLength(2);
      expect(rclone.about.mock.calls[0]![0]).toBe(signedIn.configFile);

      listing(rootWith(1, 'Backups'), []);
      expect(await service.testGoogleDrive(signedIn, '/Backups/')).toEqual({ ok: true, folder: 'empty', freeBytes: 820e9, totalBytes: 1e12 });
      expect(rclone.lsjson).toHaveBeenLastCalledWith(signedIn.configFile, 'Backups', expect.any(AbortSignal));
      listing(rootWith(1), [{ name: SKIP_MARKER, isDir: false }]);
      expect(await service.testGoogleDrive(signedIn, undefined)).toMatchObject({ ok: true, folder: 'empty' });
      listing(rootWith(1), [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }, { name: 'data', isDir: true }]);
      expect(await service.testGoogleDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: true, folder: 'target', freeBytes: 820e9, totalBytes: 1e12 });
      listing(rootWith(1), [{ name: 'a.txt', isDir: false }]);
      const aboutCalls = rclone.about.mock.calls.length;
      expect(await service.testGoogleDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: false, code: 'target_not_empty' });
      expect(rclone.about).toHaveBeenCalledTimes(aboutCalls);
      // Only the space fails: the folder is answered, without space.
      listing(rootWith(0));
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
      expect(await service.testGoogleDrive(signedIn, 'Unraid-Backup')).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });

      // A folder that may not be one is refused before rclone is asked: one level only.
      const listings = rclone.lsjson.mock.calls.length;
      for (const raw of ['Backups/Server', 'a:b']) {
        await expect(service.testGoogleDrive(signedIn, raw)).rejects.toMatchObject({ name: 'TargetError', code: 'invalid_input', field: 'path' });
      }
      expect(rclone.lsjson).toHaveBeenCalledTimes(listings);

      // A test makes nothing and stores nothing.
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(restic.init).not.toHaveBeenCalled();
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);
    });

    it('refuses a folder that breaks the rule also when addGoogleDrive is called directly', async () => {
      // The rule keeps every write inside one folder of the owner's Drive: '' would reach the root of "Meine Ablage".
      for (const raw of ['', 'Backups/Server', '../x', 'a:b', '/']) {
        const signedIn = signIn();
        const before = fs.readFileSync(signedIn.configFile);
        const err = await serviceWith().addGoogleDrive({ ...GDRIVE, path: raw }, signedIn).catch((e: unknown) => e);
        expect(err, raw).toBeInstanceOf(TargetError);
        expect(err, raw).toMatchObject({ code: 'invalid_input', field: 'path' });
        expect(fs.readFileSync(signedIn.configFile).equals(before)).toBe(true);
      }
      for (const call of [rclone.lsjson, rclone.mkdir, rclone.about, restic.init, restic.repositoryId, restic.addKey]) {
        expect(call).not.toHaveBeenCalled();
      }
      expect(targets.list()).toEqual([]);
      expect(leftIn('targets')).toEqual([]);

      // A folder that passes is stored as the rule cleans it.
      listing([]);
      const target = await serviceWith().addGoogleDrive({ ...GDRIVE, path: '/Backups/' }, signIn());
      expect(target.settings).toEqual({ path: 'Backups' });
      expect(rclone.mkdir).toHaveBeenCalledWith(targetSecrets.file(target.id, 'rclone.conf'), 'Backups', expect.any(AbortSignal));
      expect(restic.init.mock.calls[0]![0]).toMatchObject({ location: 'rclone:ziel:Backups' });
    });
  });

  describe('access', () => {
    it("gives restic the target's own config file for Google Drive", () => {
      const t = driveTarget();
      const access = serviceWith().access(t);
      expect(access).toEqual({
        location: 'rclone:ziel:Unraid-Backup',
        passwordFile: secrets.backupPasswordFile(),
        env: { RCLONE_CONFIG: targetSecrets.file(t.id, 'rclone.conf'), RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone') },
        options: rcloneOptions('/usr/local/bin/rclone'),
        limitUploadKib: 2441,
      });
      expect(access.env).not.toHaveProperty('HTTPS_PROXY');
      expect(access.env).not.toHaveProperty('RCLONE_CA_CERT');
      // The network of a test goes with it, and only then.
      expect(serviceWith({ network: NETWORK }).access(t).env).toEqual({
        RCLONE_CONFIG: targetSecrets.file(t.id, 'rclone.conf'), RCLONE_CACHE_DIR: path.join(configDir, 'cache', 'rclone'),
        HTTPS_PROXY: NETWORK.httpsProxy, RCLONE_CA_CERT: NETWORK.caFile,
      });
      // Settings that are not those of Google Drive: no access.
      const broken = targets.add({ name: 'Kaputt', kind: 'gdrive', repoId: newRepoId(), settings: {} });
      expect(() => serviceWith().access(broken)).toThrow(TypeError);
    });
  });

  describe('check', () => {
    it('checks a Google Drive target by rclone first, then by restic', async () => {
      const t = driveTarget();
      const order: string[] = [];
      rclone.about.mockImplementation(async () => {
        order.push('about');
        return { totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 };
      });
      restic.repositoryId.mockImplementation(async () => {
        order.push('repositoryId');
        return REPO_ID;
      });
      const setSpace = vi.spyOn(targets, 'setSpace');
      const setSignin = vi.spyOn(targets, 'setSignin');
      expect(await serviceWith().check(t.id)).toEqual(SPACE);
      expect(order).toEqual(['about', 'repositoryId']);
      expect(restic.repositoryId).toHaveBeenCalledWith(
        expect.objectContaining({ location: 'rclone:ziel:Unraid-Backup', env: expect.objectContaining({ RCLONE_CONFIG: targetSecrets.file(t.id, 'rclone.conf') }) }),
        expect.any(AbortSignal),
      );
      expect(setSpace).toHaveBeenCalledWith(t.id, { freeBytes: 820e9, totalBytes: 1e12 }, expect.any(String));
      expect(setSignin).toHaveBeenCalledWith(t.id, 'ok');

      // Another target in the folder, or restic fails: not reachable, without a problem.
      restic.repositoryId.mockResolvedValueOnce('f'.repeat(64));
      expect(await serviceWith().check(t.id)).toEqual(UNREACHABLE);
      // about fails another way (no network): not reachable, nothing logged, and restic is not asked after it.
      order.length = 0;
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused'));
      expect(await serviceWith().check(t.id)).toEqual(UNREACHABLE);
      expect(order).toEqual([]);
      expect(restic.repositoryId).toHaveBeenCalledTimes(2);
    });

    it('answers client_refused for Google Drive and keeps OneDrive as it was', async () => {
      const g = driveTarget('Google Drive');
      const lines: string[] = [];
      const service = serviceWith({ log: (line) => lines.push(line) });

      rclone.about.mockRejectedValueOnce(refusedClient(DELETED_CLIENT));
      expect(await service.check(g.id)).toEqual({ ...UNREACHABLE, problem: 'client_refused' });
      // Asked once: a refused client is not asked again, and it is no refusal of the sign-in.
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(g.id)!.signin).toBe('ok');
      expect(lines).toEqual([googleLine('deleted_client')]);

      // Not stored, whatever was stored: an expired sign-in stays expired.
      targets.setSignin(g.id, 'expired');
      rclone.about.mockRejectedValueOnce(refusedClient(DELETED_CLIENT));
      expect(await service.check(g.id)).toEqual({ ...UNREACHABLE, problem: 'client_refused' });
      expect(targets.get(g.id)!.signin).toBe('expired');
      // Once per change of the name.
      expect(lines).toEqual([googleLine('deleted_client')]);
      rclone.about.mockRejectedValueOnce(refusedClient(API_DISABLED));
      expect(await service.check(g.id)).toEqual({ ...UNREACHABLE, problem: 'client_refused' });
      expect(lines).toEqual([googleLine('deleted_client'), googleLine('accessNotConfigured')]);
      expect(restic.repositoryId).not.toHaveBeenCalled();

      // OneDrive with the same words: as it was, not reachable without a problem, Microsoft's line by its name.
      const o = oneDriveTarget('OneDrive');
      rclone.about.mockRejectedValueOnce(refusedClient(DELETED_CLIENT.replace('deleted_client', 'invalid_client')));
      const health = await service.check(o.id);
      expect(health).toEqual(UNREACHABLE);
      expect(health).not.toHaveProperty('problem');
      expect(lines.at(-1)).toBe('Pr\u00fcfung von \u201eOneDrive\u201c: Microsoft lehnt den Zugang von rclone ab (invalid_client)');
      // A name only Google gives is no name for OneDrive.
      rclone.about.mockRejectedValueOnce(refusedClient(DELETED_CLIENT));
      expect(await service.check(o.id)).toEqual(UNREACHABLE);
      rclone.about.mockRejectedValueOnce(refusedClient(API_DISABLED));
      expect(await service.check(o.id)).toEqual(UNREACHABLE);
      expect(lines).toHaveLength(3);
      expect(targets.get(o.id)!.signin).toBe('ok');
      expect(restic.repositoryId).not.toHaveBeenCalled();
    });

    it('marks a Google Drive sign-in expired only when Google refuses it twice in a row', async () => {
      const t = driveTarget();
      const service = serviceWith();

      // Refused once, then taken: reachable, still 'ok'.
      rclone.about.mockRejectedValueOnce(refusedSignIn());
      expect(await service.check(t.id)).toEqual(SPACE);
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(targets.get(t.id)!.signin).toBe('ok');

      // Refused, then failed for another reason: not two refusals in a row.
      rclone.about.mockClear();
      restic.repositoryId.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, ''));
      expect(await service.check(t.id)).toEqual(UNREACHABLE);
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('ok');

      // Refused, then the client refused: the client's answer, not expired.
      rclone.about.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(refusedClient(DELETED_CLIENT));
      expect(await service.check(t.id)).toEqual({ ...UNREACHABLE, problem: 'client_refused' });
      expect(targets.get(t.id)!.signin).toBe('ok');

      // Refused twice in a row: expired, and restic is never asked.
      rclone.about.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(refusedSignIn());
      expect(await service.check(t.id)).toEqual({ ...UNREACHABLE, problem: 'signin_expired' });
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('expired');

      // Taken again: 'ok'.
      expect(await service.check(t.id)).toEqual(SPACE);
      expect(targets.get(t.id)!.signin).toBe('ok');

      // A limit that strikes after a refusal is a check out of time, never an expired sign-in.
      restic.repositoryId.mockClear();
      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockImplementationOnce(() => new Promise(() => {}));
      expect(await serviceWith({ limits: LIMITS_50 }).check(t.id)).toEqual({ ...UNREACHABLE, timedOutAfterMs: 50 });
      expect(targets.get(t.id)!.signin).toBe('ok');
      expect(restic.repositoryId).not.toHaveBeenCalled();
    });

    it('asks Google quickly in a check, and only Google', async () => {
      const g = driveTarget();
      const o = oneDriveTarget();
      const box = remoteTarget('Storage Box');
      idsAtTheirPlaces(g, o, box);
      const service = serviceWith();
      const gConf = targetSecrets.file(g.id, 'rclone.conf');
      const oConf = targetSecrets.file(o.id, 'rclone.conf');
      const lastAbout = (): unknown[] => rclone.about.mock.calls.at(-1)!;

      // The list of targets, "Verbindung testen" and the weekly check: --low-level-retries=1 (Spec G21).
      await service.check(g.id);
      expect(lastAbout()).toStrictEqual([gConf, expect.any(AbortSignal), { quick: true }]);
      await service.checkShared(g.id);
      expect(lastAbout()).toStrictEqual([gConf, expect.any(AbortSignal), { quick: true }]);
      // The start of a run or a restore keeps rclone's retries: a request lost at night must not skip a backup (F2).
      await service.check(g.id, undefined, { limit: 'runCheck' });
      expect(lastAbout()).toHaveLength(2);
      expect(lastAbout()).toStrictEqual([gConf, expect.any(AbortSignal)]);

      // OneDrive and the Storage Box: about with exactly two arguments, as before (F25).
      for (const limit of ['check', 'runCheck'] as const) {
        await service.check(o.id, undefined, { limit });
        expect(lastAbout()).toHaveLength(2);
        expect(lastAbout()).toStrictEqual([oConf, expect.any(AbortSignal)]);
        await service.check(box.id, undefined, { limit });
        expect(lastAbout()).toHaveLength(2);
        expect(lastAbout()).toStrictEqual([targetSecrets.file(box.id, 'rclone.conf'), expect.any(AbortSignal)]);
      }
      await service.checkShared(o.id);
      expect(lastAbout()).toHaveLength(2);
      expect(rclone.about).toHaveBeenCalledTimes(8);
    });

    it('keeps a good check good when storing the sign-in fails', async () => {
      const targetsOfBoth = [oneDriveTarget(), driveTarget()];
      idsAtTheirPlaces(...targetsOfBoth);
      vi.spyOn(targets, 'setSignin').mockImplementation(() => {
        throw new Error('database is locked');
      });
      for (const t of targetsOfBoth) {
        restic.repositoryId.mockClear();
        expect(await serviceWith().check(t.id), t.kind).toEqual(SPACE);
        expect(restic.repositoryId, t.kind).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('reSignInGoogle', () => {
    it('refuses a new sign-in that does not see the folder and writes nothing', async () => {
      const t = driveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const before = fs.readFileSync(file);
      // Another account, another client, or a folder Google no longer shows: a file of the name and a folder that
      // differs in case are not the folder.
      const root: RemoteEntry[] = [...rootWith(0), { name: 'Unraid-Backup', isDir: false }, { name: 'unraid-backup', isDir: true }];
      for (const answer of [root, [], null]) {
        listing(answer);
        const signedIn = signIn(9);
        const err = await serviceWith().reSignInGoogle(t.id, signedIn).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TargetError);
        expect(err).toMatchObject({ code: 'gdrive_other_account' });
        // The root was looked at with the sign-in's file.
        expect(rclone.lsjson).toHaveBeenLastCalledWith(signedIn.configFile, '', expect.any(AbortSignal));
      }
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(rclone.about).not.toHaveBeenCalled();
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(targets.get(t.id)!.signin).toBe('expired');

      // Also when the target's file is missing: nothing is written.
      fs.rmSync(file);
      listing([]);
      await expect(serviceWith().reSignInGoogle(t.id, signIn(9))).rejects.toMatchObject({ code: 'gdrive_other_account' });
      expect(fs.existsSync(file)).toBe(false);

      // An unknown target, and one that is no Google Drive; and OneDrive's own way for a Google Drive target.
      listing(rootWith(1));
      await expect(serviceWith().reSignInGoogle(randomUUID(), signIn(9))).rejects.toMatchObject({ code: 'not_found' });
      const o = oneDriveTarget();
      const oFile = fs.readFileSync(targetSecrets.file(o.id, 'rclone.conf'));
      await expect(serviceWith().reSignInGoogle(o.id, signIn(9))).rejects.toMatchObject({ code: 'invalid_input', field: 'kind' });
      expect(fs.readFileSync(targetSecrets.file(o.id, 'rclone.conf')).equals(oFile)).toBe(true);
      const box = remoteTarget('Storage Box');
      await expect(serviceWith().reSignInGoogle(box.id, signIn(9))).rejects.toMatchObject({ code: 'invalid_input', field: 'kind' });
      const other = driveTarget('Zweite Ablage', { path: 'Zweites', repoId: newRepoId() });
      const otherBefore = fs.readFileSync(targetSecrets.file(other.id, 'rclone.conf'));
      await expect(serviceWith().reSignIn(other.id, { configFile: signIn(9).configFile, driveId: 'abc123', driveType: 'personal' }))
        .rejects.toMatchObject({ code: 'invalid_input', field: 'kind' });
      expect(fs.readFileSync(targetSecrets.file(other.id, 'rclone.conf')).equals(otherBefore)).toBe(true);
    });

    it('writes only the token line at a new sign-in to Google', async () => {
      const t = driveTarget('Google Drive', { conf: confOf(0) });
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      const before = fs.readFileSync(file, 'utf8').split('\n');
      // The sign-in's file differs in more than the token: only its token may come over.
      const signedIn = signIn(9, confOf(9, OTHER_SECRET));
      const signInBefore = fs.readFileSync(signedIn.configFile);
      let untouchedAtLook = false;
      rclone.lsjson.mockImplementation(async (_config, remotePath) => {
        untouchedAtLook = fs.readFileSync(file, 'utf8') === before.join('\n');
        return remotePath === '' ? rootWith(1) : [];
      });
      let seen: string | null = null;
      rclone.about.mockImplementation(async (config) => {
        seen = fs.readFileSync(config, 'utf8');
        // rclone renews the access during the check, in the target's file: the app does not write over it afterwards.
        fs.writeFileSync(config, withToken(seen, tokenOf(10)));
        return { totalBytes: 1e12, usedBytes: 180e9, freeBytes: 820e9 };
      });

      expect(await serviceWith().reSignInGoogle(t.id, signedIn)).toEqual(SPACE);
      expect(untouchedAtLook).toBe(true);
      expect(rclone.lsjson).toHaveBeenCalledTimes(1);
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(rclone.about.mock.calls[0]).toStrictEqual([file, expect.any(AbortSignal), { quick: true }]);
      expect(restic.repositoryId).toHaveBeenCalledTimes(1);
      const written = seen!.split('\n');
      expect(written).toHaveLength(before.length);
      const tokenLine = before.findIndex((l) => l.startsWith('token = '));
      expect(written.flatMap((l, i) => (l === before[i] ? [] : [i]))).toEqual([tokenLine]);
      expect(written[tokenLine]).toBe(`token = ${tokenOf(9)}`);
      expect(tokenIn(file)).toBe(tokenOf(10));
      expect(parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!.client_secret).toBe(TEST_CLIENT.clientSecret);
      expect(targets.get(t.id)!.signin).toBe('ok');
      expect(fs.readFileSync(signedIn.configFile).equals(signInBefore)).toBe(true);
    });

    it("takes the access rclone renewed in the sign-in's file while the root was looked at", async () => {
      // The sign-in's access has expired by then: rclone renews it into the sign-in's file at the look. The app reads
      // that file after the look, never an older copy of it.
      const t = driveTarget();
      const signedIn = signIn(9);
      rclone.lsjson.mockImplementation(async (config) => {
        fs.writeFileSync(config, withToken(fs.readFileSync(config, 'utf8'), tokenOf(11)));
        return rootWith(1);
      });
      await serviceWith().reSignInGoogle(t.id, signedIn);
      expect(tokenIn(targetSecrets.file(t.id, 'rclone.conf'))).toBe(tokenOf(11));
    });

    it("writes the target's file anew at a new sign-in to Google when it is missing", async () => {
      // rclone ended between its two renames: the file is gone. It is written from the sign-in's file alone (its client
      // and its token), never from an old copy.
      const t = driveTarget();
      targets.setSignin(t.id, 'expired');
      const file = targetSecrets.file(t.id, 'rclone.conf');
      fs.rmSync(file);
      listing(rootWith(1));
      const health = await serviceWith().reSignInGoogle(t.id, signIn(9, confOf(9, OTHER_SECRET, OTHER_CLIENT_ID)));
      expect(fs.readFileSync(file, 'utf8')).toBe(confOf(9, OTHER_SECRET, OTHER_CLIENT_ID));
      expect(health).toEqual(SPACE);
      expect(rclone.about).toHaveBeenCalledTimes(1);
      expect(targets.get(t.id)!.signin).toBe('ok');
    });

    it.skipIf(process.platform === 'win32')("writes a Google Drive target's file 0600 at a new sign-in (Linux only: Windows has no mode bits)", async () => {
      const t = driveTarget();
      const file = targetSecrets.file(t.id, 'rclone.conf');
      fs.chmodSync(file, 0o644);
      listing(rootWith(1));
      await serviceWith().reSignInGoogle(t.id, signIn(9));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      // Written anew, too.
      fs.rmSync(file);
      await serviceWith().reSignInGoogle(t.id, signIn(8));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      // And when the client secret is replaced.
      fs.chmodSync(file, 0o644);
      serviceWith().replaceGoogleClientSecret(OTHER_SECRET);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it('takes the sign-in for ok once the new access is written, and expired again only after two refusals', async () => {
      const t = driveTarget();
      targets.setSignin(t.id, 'expired');
      listing(rootWith(1));
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, 'proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused'));
      const health = await serviceWith().reSignInGoogle(t.id, signIn(9));
      expect(health).toEqual(UNREACHABLE);
      expect(health).not.toHaveProperty('problem');
      expect(tokenIn(targetSecrets.file(t.id, 'rclone.conf'))).toBe(tokenOf(9));
      expect(targets.get(t.id)!.signin).toBe('ok');

      rclone.about.mockRejectedValueOnce(refusedSignIn()).mockRejectedValueOnce(refusedSignIn());
      expect(await serviceWith().reSignInGoogle(t.id, signIn(8))).toEqual({ ...UNREACHABLE, problem: 'signin_expired' });
      expect(targets.get(t.id)!.signin).toBe('expired');
      expect(restic.repositoryId).not.toHaveBeenCalled();
    });
  });

  describe('replaceGoogleClientSecret', () => {
    it('replaces only the client_secret line of every Google Drive target', async () => {
      const first = driveTarget('Google Drive');
      const second = driveTarget('Zweite Ablage', { path: 'Zweites', repoId: newRepoId() });
      // rclone renewed the second's access in place, and wrote the file with CRLF as it does under Windows (Spec G8).
      const renewed = confOf(7).replaceAll('\n', '\r\n');
      fs.writeFileSync(targetSecrets.file(second.id, 'rclone.conf'), renewed);
      const gone = driveTarget('Dritte Ablage', { path: 'Drittes', repoId: newRepoId() });
      fs.rmSync(targetSecrets.file(gone.id, 'rclone.conf'));
      const o = oneDriveTarget();
      const box = remoteTarget('Storage Box');
      const untouched = [o, box].map((t) => fs.readFileSync(targetSecrets.file(t.id, 'rclone.conf')));
      const lines: string[] = [];

      serviceWith({ log: (line) => lines.push(line) }).replaceGoogleClientSecret(OTHER_SECRET);

      for (const [t, before, ending] of [[first, confOf(0), ''], [second, renewed, '\r']] as const) {
        const after = fs.readFileSync(targetSecrets.file(t.id, 'rclone.conf'), 'utf8').split('\n');
        const was = before.split('\n');
        expect(after, t.name).toHaveLength(was.length);
        const secretLine = was.findIndex((l) => l.startsWith('client_secret = '));
        expect(after.flatMap((l, i) => (l === was[i] ? [] : [i])), t.name).toEqual([secretLine]);
        expect(after[secretLine], t.name).toBe(`client_secret = ${OTHER_SECRET}${ending}`);
      }
      // The renewal stays: the line is replaced in the file as it is now.
      expect(tokenIn(targetSecrets.file(second.id, 'rclone.conf'))).toBe(tokenOf(7));
      // A missing file stays missing (a new sign-in writes it anew); the other kinds are not touched.
      expect(fs.existsSync(targetSecrets.file(gone.id, 'rclone.conf'))).toBe(false);
      [o, box].forEach((t, i) => expect(fs.readFileSync(targetSecrets.file(t.id, 'rclone.conf')).equals(untouched[i]!)).toBe(true));
      for (const call of [rclone.about, rclone.lsjson, restic.repositoryId]) expect(call).not.toHaveBeenCalled();
      expect(lines.join('\n')).not.toContain(OTHER_SECRET);
    });

    it('writes no file when one of them cannot take the client secret', () => {
      const good = driveTarget('Google Drive');
      const broken = driveTarget('Kaputte Ablage', { path: 'Kaputt', conf: '[ziel]\ntype = drive\nscope = drive.file\n', repoId: newRepoId() });
      const before = [good, broken].map((t) => fs.readFileSync(targetSecrets.file(t.id, 'rclone.conf')));
      const err = (() => {
        try {
          serviceWith().replaceGoogleClientSecret(OTHER_SECRET);
        } catch (e) {
          return e;
        }
        return null;
      })();
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).not.toContain(OTHER_SECRET);
      [good, broken].forEach((t, i) => expect(fs.readFileSync(targetSecrets.file(t.id, 'rclone.conf')).equals(before[i]!)).toBe(true));
    });

    it('is safe to repeat when a write fails on the way', () => {
      driveTarget('Google Drive');
      driveTarget('Zweite Ablage', { path: 'Zweites', repoId: newRepoId() });
      driveTarget('Dritte Ablage', { path: 'Drittes', repoId: newRepoId() });
      const files = targets.list().filter((t) => t.kind === 'gdrive').map((t) => targetSecrets.file(t.id, 'rclone.conf'));
      expect(files).toHaveLength(3);
      // The third holds an access rclone renewed in place.
      fs.writeFileSync(files[2]!, confOf(7));
      const before = files.map((file) => fs.readFileSync(file));
      const write = targetSecrets.write.bind(targetSecrets);
      let writes = 0;
      vi.spyOn(targetSecrets, 'write').mockImplementation((id, name, content) => {
        writes += 1;
        if (writes === 2) throw new Error('the disk is full');
        write(id, name, content);
      });
      const service = serviceWith();

      expect(() => service.replaceGoogleClientSecret(OTHER_SECRET)).toThrow('the disk is full');
      expect(fs.readFileSync(files[0]!, 'utf8')).toBe(confOf(0, OTHER_SECRET));
      [1, 2].forEach((i) => expect(fs.readFileSync(files[i]!).equals(before[i]!), `file ${i + 1}`).toBe(true));

      // Meanwhile rclone renews the access in the first file, which holds the new secret already.
      fs.writeFileSync(files[0]!, confOf(8, OTHER_SECRET));
      const pending = files.map((file) => fs.readFileSync(file, 'utf8'));
      service.replaceGoogleClientSecret(OTHER_SECRET);

      files.forEach((file, i) => {
        const after = fs.readFileSync(file, 'utf8').split('\n');
        const was = pending[i]!.split('\n');
        expect(after, `file ${i + 1}`).toHaveLength(was.length);
        const secretLine = was.findIndex((l) => l.startsWith('client_secret = '));
        expect(after[secretLine], `file ${i + 1}`).toBe(`client_secret = ${OTHER_SECRET}`);
        expect(after.filter((l, j) => j !== secretLine), `file ${i + 1}`).toEqual(was.filter((l, j) => j !== secretLine));
      });
      expect(tokenIn(files[0]!)).toBe(tokenOf(8));
      expect(tokenIn(files[1]!)).toBe(tokenOf(0));
      expect(tokenIn(files[2]!)).toBe(tokenOf(7));
      expect(writes).toBe(5);
    });
  });

  describe('googleClientIdOfTargets', () => {
    it("takes the client id from a target's file when none is stored", () => {
      const service = serviceWith();
      expect(service.googleClientIdOfTargets()).toBeNull();
      oneDriveTarget();
      remoteTarget('Storage Box');
      expect(service.googleClientIdOfTargets()).toBeNull();

      // The first Google Drive target in the order of the list whose file has one; a missing file is passed over (F40).
      const first = driveTarget('Google Drive', { conf: confOf(0, TEST_CLIENT.clientSecret, OTHER_CLIENT_ID) });
      const firstFile = targetSecrets.file(first.id, 'rclone.conf');
      const kept = fs.readFileSync(firstFile);
      fs.rmSync(firstFile);
      driveTarget('Zweite Ablage', { path: 'Zweites', repoId: newRepoId() });
      expect(service.googleClientIdOfTargets()).toBe(TEST_CLIENT.clientId);
      fs.writeFileSync(firstFile, kept);
      expect(service.googleClientIdOfTargets()).toBe(OTHER_CLIENT_ID);
    });

    it('passes over a file that cannot be read or holds no client id', () => {
      driveTarget('Google Drive');
      driveTarget('Zweite Ablage', { path: 'Zweites', repoId: newRepoId() });
      driveTarget('Dritte Ablage', { path: 'Drittes', repoId: newRepoId() });
      const files = targets.list().filter((t) => t.kind === 'gdrive').map((t) => targetSecrets.file(t.id, 'rclone.conf'));
      expect(files).toHaveLength(3);
      // The first cannot be read: its name is a folder (EISDIR on Windows and Linux alike).
      fs.rmSync(files[0]!);
      fs.mkdirSync(files[0]!);
      const withoutClientId = confOf(0).split('\n').filter((l) => !l.startsWith('client_id = ')).join('\n');
      expect(withoutClientId).not.toContain('client_id');
      fs.writeFileSync(files[1]!, withoutClientId);
      fs.writeFileSync(files[2]!, confOf(0, TEST_CLIENT.clientSecret, OTHER_CLIENT_ID));
      const lines: string[] = [];
      const service = serviceWith({ log: (line) => lines.push(line) });

      expect(service.googleClientIdOfTargets()).toBe(OTHER_CLIENT_ID);

      // None of the three can give one: as without a Google Drive target.
      fs.writeFileSync(files[2]!, withoutClientId);
      expect(service.googleClientIdOfTargets()).toBeNull();
      expect(lines).toEqual([]);
    });
  });
});

describe('a check noted in the store (Design 5.2)', () => {
  /** A clock the test moves; the local constructor keeps it the same in every zone. */
  let clock: Date;
  const serviceNow = (opts: Partial<TargetServiceDeps> = {}): TargetService => serviceWith({ now: () => clock, ...opts });
  const minutes = (n: number): void => {
    clock = new Date(clock.getTime() + n * 60_000);
  };

  beforeEach(() => {
    clock = new Date(2026, 11, 14, 12, 0);
  });

  it('check records each kind of problem through recordCheck', async () => {
    expect(checkOutcomeOf({ reachable: true, freeBytes: 5, totalBytes: 9 })).toEqual({ kind: 'reachable', freeBytes: 5, totalBytes: 9 });
    expect(checkOutcomeOf({ reachable: true, freeBytes: null, totalBytes: null })).toEqual({ kind: 'reachable', freeBytes: null, totalBytes: null });
    const off = { reachable: false, freeBytes: null, totalBytes: null } as const;
    expect(checkOutcomeOf({ ...off, problem: 'auth_failed' })).toEqual({ kind: 'refused', problem: 'auth' });
    expect(checkOutcomeOf({ ...off, problem: 's3_refused' })).toEqual({ kind: 'refused', problem: 's3' });
    expect(checkOutcomeOf({ ...off, problem: 'host_key_changed' })).toEqual({ kind: 'refused', problem: 'host_key' });
    expect(checkOutcomeOf({ ...off, problem: 'signin_expired' })).toEqual({ kind: 'own_reason' });
    expect(checkOutcomeOf({ ...off, problem: 'usb_missing' })).toEqual({ kind: 'own_reason' });
    expect(checkOutcomeOf({ ...off, problem: 'client_refused' })).toEqual({ kind: 'unreachable' });
    expect(checkOutcomeOf({ ...off, timedOutAfterMs: 50 })).toEqual({ kind: 'unreachable' });
    expect(checkOutcomeOf(off)).toEqual({ kind: 'unreachable' });

    // Through the service: each answer goes to the store, dated by its clock.
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const recordCheck = vi.spyOn(targets, 'recordCheck');
    const at = clock.toISOString();
    await serviceNow().check(t.id);
    expect(recordCheck).toHaveBeenLastCalledWith(t.id, { kind: 'reachable', freeBytes: 820e9, totalBytes: 1e12 }, at);
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, 'rclone: ssh: handshake failed: knownhosts: key mismatch'));
    await serviceNow().check(t.id);
    expect(recordCheck).toHaveBeenLastCalledWith(t.id, { kind: 'refused', problem: 'host_key' }, at);
    expect(targets.get(t.id)).toMatchObject({ reachProblem: 'host_key', lastCheckAt: at });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, 'ssh: handshake failed: ssh: unable to authenticate'));
    await serviceNow().checkShared(t.id);
    expect(recordCheck).toHaveBeenLastCalledWith(t.id, { kind: 'refused', problem: 'auth' }, at);
    restic.repositoryId.mockResolvedValueOnce('f'.repeat(64));
    await serviceNow().check(t.id, undefined, { limit: 'runCheck' });
    expect(recordCheck).toHaveBeenLastCalledWith(t.id, { kind: 'unreachable' }, at);
    // At the limit: not reachable.
    restic.repositoryId.mockImplementationOnce(() => new Promise(() => {}));
    expect(await serviceNow({ limits: LIMITS_50 }).check(t.id)).toMatchObject({ timedOutAfterMs: 50 });
    expect(recordCheck).toHaveBeenLastCalledWith(t.id, { kind: 'unreachable' }, at);
    expect(recordCheck).toHaveBeenCalledTimes(5);

    // Ended by the caller's own signal: that tells nothing of the target, nothing is noted.
    const caller = new AbortController();
    restic.repositoryId.mockImplementationOnce(() => new Promise(() => {}));
    const ended = serviceNow().check(t.id, caller.signal);
    caller.abort();
    expect(await ended).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(recordCheck).toHaveBeenCalledTimes(5);
    // An unknown target: nothing noted, as before.
    await expect(serviceNow().check('fehlt')).rejects.toMatchObject({ code: 'not_found' });
    expect(recordCheck).toHaveBeenCalledTimes(5);
  });

  it('two failed checks 30 minutes apart make the target unreachable', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'other', 1, HANDSHAKE_DROPPED));
    const first = clock.toISOString();
    await serviceNow().check(t.id);
    expect(targets.get(t.id)).toMatchObject({ reachProblem: 'unreachable', unreachableChecks: 1, unreachableSince: first, lastCheckAt: first });
    expect(reachReasonOf(targets.get(t.id)!, clock)).toBeNull();
    // A second one 29 minutes later is not yet enough.
    minutes(29);
    await serviceNow().check(t.id);
    expect(reachReasonOf(targets.get(t.id)!, clock)).toBeNull();
    minutes(1);
    await serviceNow().check(t.id);
    expect(targets.get(t.id)).toMatchObject({ unreachableChecks: 3, unreachableSince: first });
    expect(reachReasonOf(targets.get(t.id)!, clock)).toMatchObject({ code: 'target_unreachable', targetId: t.id, days: 0 });
    // Reached again: gone.
    restic.repositoryId.mockResolvedValue(REPO_ID);
    await serviceNow().check(t.id);
    expect(targets.get(t.id)).toMatchObject({ reachProblem: null, unreachableChecks: 0, unreachableSince: null });
    expect(reachReasonOf(targets.get(t.id)!, clock)).toBeNull();
  });

  it('check reads the space of a local disk and of a usb disk', async () => {
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const usbPlace = path.join(dataRoot, 'disks', 'usb', 'backup');
    fs.mkdirSync(usbPlace, { recursive: true });
    // The disk is there when its target is: restic's config file at the place.
    fs.writeFileSync(path.join(usbPlace, 'config'), 'x');
    const usb = targets.add({ name: 'USB-Platte', kind: 'usb', location: usbPlace, repoId: 'c'.repeat(64) });
    for (const t of [local, usb]) {
      restic.repositoryId.mockResolvedValue(t.repoId);
      const health = await serviceNow().check(t.id);
      expect(health).toMatchObject({ reachable: true });
      const stored = targets.get(t.id)!;
      expect(stored.freeBytes).toBe(health.freeBytes);
      expect(stored.totalBytes).toBe(health.totalBytes);
      expect(stored.freeBytes).toBeGreaterThan(0);
      expect(stored).toMatchObject({ checkedAt: clock.toISOString(), lastCheckAt: clock.toISOString() });
    }
  });

  it('a page check of usb or nas never makes target_unreachable, also not twice', async () => {
    const usbPlace = path.join(dataRoot, 'disks', 'usb', 'backup');
    fs.mkdirSync(usbPlace, { recursive: true });
    fs.writeFileSync(path.join(usbPlace, 'config'), 'x');
    // The target at the USB disk is there, but restic fails (locked): not reachable (red), not missing.
    const usb = targets.add({ name: 'USB-Platte', kind: 'usb', location: usbPlace, repoId: 'c'.repeat(64) });
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'other', 1, ''));
    const nas = targets.add({
      name: 'NAS', kind: 'nas', repoId: REPO_ID, settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    vi.spyOn(nasHandler, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    for (const t of [usb, nas]) {
      for (let i = 0; i < 3; i++) {
        expect(await serviceNow().checkShared(t.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
        minutes(30);
      }
      expect(targets.get(t.id)).toMatchObject({ reachProblem: null, unreachableChecks: 0, unreachableSince: null });
      expect(targets.get(t.id)!.lastCheckAt).not.toBeNull();
      expect(reachReasonOf(targets.get(t.id)!, clock)).toBeNull();
    }
  });

  it('nas with auth_failed makes target_refused', async () => {
    const nas = targets.add({
      name: 'NAS', kind: 'nas', repoId: REPO_ID, settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    vi.spyOn(nasHandler, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null, problem: 'auth_failed' });
    await serviceNow().check(nas.id);
    expect(targets.get(nas.id)).toMatchObject({ reachProblem: 'auth' });
    expect(reachReasonOf(targets.get(nas.id)!, clock)).toMatchObject({ code: 'target_refused', targetId: nas.id, target: 'NAS', why: 'auth' });
  });

  it('a written check emits changed overview', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const emit = vi.fn();
    await serviceNow({ events: { emit } }).check(t.id);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'changed', what: 'overview' });
    // Not written (the store refuses): nothing said, the answer stands, a line by the error's name.
    vi.spyOn(targets, 'recordCheck').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    const lines: string[] = [];
    expect(await serviceNow({ events: { emit }, log: (line) => lines.push(line) }).check(t.id)).toMatchObject({ reachable: true });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['Das Ergebnis der Verbindungsprüfung wurde nicht gespeichert: Error']);
    // Ended by the caller: nothing written, nothing said.
    const caller = new AbortController();
    restic.repositoryId.mockImplementationOnce(() => new Promise(() => {}));
    const ended = serviceNow({ events: { emit } }).check(t.id, caller.signal);
    caller.abort();
    await ended;
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('a check inside a work (it brings its signal) is written but emits nothing: the work tells its own end', async () => {
    // A work that closed the gate of the target (deleting states, a clean-up) checks it with its signal; a changed
    // overview then would make the page „Wiederherstellen" read the states at the closed gate (409 target_busy).
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const emit = vi.fn();
    const record = vi.spyOn(targets, 'recordCheck');
    expect(await serviceNow({ events: { emit } }).check(t.id, new AbortController().signal)).toMatchObject({ reachable: true });
    expect(record).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
    // At the start of a run as well.
    await serviceNow({ events: { emit } }).check(t.id, new AbortController().signal, { limit: 'runCheck' });
    expect(record).toHaveBeenCalledTimes(2);
    expect(emit).not.toHaveBeenCalled();
    // Without a signal (a request of the page, the daily check), and the check changed what the overview shows (Etappe 13,
    // A2: here the target is no longer reached): emitted.
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, HANDSHAKE_DROPPED));
    await serviceNow({ events: { emit } }).check(t.id);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'changed', what: 'overview' });
  });
});

describe('what the last check found, remembered (Etappe 13, A1)', () => {
  /** A clock the test moves; the local constructor keeps it the same in every zone. */
  let clock: Date;
  const serviceNow = (opts: Partial<TargetServiceDeps> = {}): TargetService => serviceWith({ now: () => clock, ...opts });
  const minutes = (n: number): void => {
    clock = new Date(clock.getTime() + n * 60_000);
  };

  beforeEach(() => {
    clock = new Date(2026, 11, 14, 12, 0);
  });

  it('knownHealth gives the health of the last check and when, by the clock of the service; also of a check in a work', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const service = serviceNow();
    expect(service.knownHealth(t.id)).toBeNull();
    await service.check(t.id);
    expect(service.knownHealth(t.id)).toEqual({ health: { reachable: true, freeBytes: 820e9, totalBytes: 1e12 }, at: clock.getTime() });
    minutes(5);
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, 'ssh: handshake failed: ssh: unable to authenticate'));
    await service.checkShared(t.id);
    expect(service.knownHealth(t.id)).toEqual({
      health: { reachable: false, freeBytes: null, totalBytes: null, problem: 'auth_failed' }, at: clock.getTime(),
    });
    minutes(5);
    await service.check(t.id, new AbortController().signal, { limit: 'runCheck' });
    expect(service.knownHealth(t.id)).toEqual({ health: { reachable: true, freeBytes: 820e9, totalBytes: 1e12 }, at: clock.getTime() });
    // A check ended by the caller tells nothing of the target: what was remembered stays.
    const remembered = service.knownHealth(t.id);
    minutes(5);
    const caller = new AbortController();
    restic.repositoryId.mockImplementationOnce(() => new Promise(() => {}));
    const ended = service.check(t.id, caller.signal);
    caller.abort();
    await ended;
    expect(service.knownHealth(t.id)).toEqual(remembered);
    // An unknown target has none.
    expect(service.knownHealth('fehlt')).toBeNull();
  });

  it('checkingNow says whether a shared check of the target is out', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const other = remoteTarget('Andere Box', { path: 'anders' });
    const service = serviceNow();
    expect(service.checkingNow(t.id)).toBe(false);
    const answer = Promise.withResolvers<string>();
    restic.repositoryId.mockImplementationOnce(() => answer.promise);
    const out = service.checkShared(t.id);
    expect(service.checkingNow(t.id)).toBe(true);
    expect(service.checkingNow(other.id)).toBe(false);
    answer.resolve(REPO_ID);
    await out;
    expect(service.checkingNow(t.id)).toBe(false);
    // A check of a work is not shared: it is not what checkingNow tells.
    const held = Promise.withResolvers<string>();
    restic.repositoryId.mockImplementationOnce(() => held.promise);
    const own = service.check(t.id);
    expect(service.checkingNow(t.id)).toBe(false);
    held.resolve(REPO_ID);
    await own;
  });

  it('after a start, knownHealth is made from the stored row, without a check', async () => {
    const at = new Date(2026, 11, 13, 3, 0).toISOString();
    const fresh = (): TargetService => serviceNow();
    const box = (name: string): Target => remoteTarget(name, { path: name.replaceAll(' ', '-') });

    // Never checked: none.
    const never = box('Nie geprüft');
    expect(fresh().knownHealth(never.id)).toBeNull();

    const reached = box('Erreichbar');
    targets.recordCheck(reached.id, { kind: 'reachable', freeBytes: 5_000, totalBytes: 9_000 }, at);
    expect(fresh().knownHealth(reached.id)).toEqual({ health: { reachable: true, freeBytes: 5_000, totalBytes: 9_000 }, at: Date.parse(at) });

    // Not reached: the space as stored, no problem named.
    const gone = box('Weg');
    targets.recordCheck(gone.id, { kind: 'reachable', freeBytes: 5_000, totalBytes: 9_000 }, at);
    targets.recordCheck(gone.id, { kind: 'unreachable' }, at);
    expect(fresh().knownHealth(gone.id)).toEqual({ health: { reachable: false, freeBytes: 5_000, totalBytes: 9_000 }, at: Date.parse(at) });

    for (const [problem, said] of [['auth', 'auth_failed'], ['host_key', 'host_key_changed'], ['s3', 's3_refused']] as const) {
      const refused = box(`Abgelehnt ${problem}`);
      targets.recordCheck(refused.id, { kind: 'refused', problem }, at);
      expect(fresh().knownHealth(refused.id)).toEqual({
        health: { reachable: false, freeBytes: null, totalBytes: null, problem: said }, at: Date.parse(at),
      });
    }

    const expired = targets.add({
      name: 'OneDrive', kind: 'onedrive', repoId: REPO_ID, settings: { path: 'U', driveId: 'abc123', driveType: 'personal' }, signin: 'ok',
    });
    targets.setSignin(expired.id, 'expired');
    targets.recordCheck(expired.id, { kind: 'own_reason' }, at);
    expect(fresh().knownHealth(expired.id)).toEqual({
      health: { reachable: false, freeBytes: null, totalBytes: null, problem: 'signin_expired' }, at: Date.parse(at),
    });

    // Nothing was asked for any of it.
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(rclone.about).not.toHaveBeenCalled();
  });

  it('after a start, the row of a usb disk or a NAS tells nothing; one check of this service does (Nachbesserung, Fix 1)', async () => {
    const at = new Date(2026, 11, 13, 3, 0).toISOString();
    const usbPlace = path.join(dataRoot, 'disks', 'usb', 'backup');
    fs.mkdirSync(usbPlace, { recursive: true });
    fs.writeFileSync(path.join(usbPlace, 'config'), 'x');
    const usb = targets.add({ name: 'USB-Platte', kind: 'usb', location: usbPlace, repoId: newRepoId() });
    const nas = targets.add({
      name: 'NAS', kind: 'nas', repoId: newRepoId(), settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: newRepoId() });
    for (const t of [usb, nas, local]) targets.recordCheck(t.id, { kind: 'reachable', freeBytes: 5_000, totalBytes: 9_000 }, at);
    // The store never notes that a usb disk or a NAS was not reached: its row cannot say „reached“.
    const service = serviceNow();
    expect(service.knownHealth(usb.id)).toBeNull();
    expect(service.knownHealth(nas.id)).toBeNull();
    // A local target with the same row answers from it.
    expect(service.knownHealth(local.id)).toEqual({ health: { reachable: true, freeBytes: 5_000, totalBytes: 9_000 }, at: Date.parse(at) });

    // One check of this service each: what it found, also „not reached“ (the row still says nothing of it).
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'other', 1, ''));
    vi.spyOn(nasHandler, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    await service.checkShared(usb.id);
    await service.checkShared(nas.id);
    expect(targets.get(usb.id)).toMatchObject({ reachProblem: null, unreachableSince: null });
    expect(service.knownHealth(usb.id)).toEqual({ health: { reachable: false, freeBytes: null, totalBytes: null }, at: clock.getTime() });
    expect(service.knownHealth(nas.id)).toEqual({ health: { reachable: false, freeBytes: null, totalBytes: null }, at: clock.getTime() });
  });

  it('the newer of what is remembered and what the row tells wins; at the same time the remembered one (Nachbesserung, Fix 2)', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    // The limit of 50 ms is fake time: the check ends when the test says so, and no later check meets it on a loaded machine.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const service = serviceNow({ limits: LIMITS_50 });
    // Remembered: not reached at T, at the limit (the row cannot tell timedOutAfterMs).
    const hung = Promise.withResolvers<void>();
    restic.repositoryId.mockImplementationOnce(() => {
      hung.resolve();
      return new Promise(() => {});
    });
    const out = service.check(t.id);
    await hung.promise;
    await vi.advanceTimersByTimeAsync(50);
    await out;
    const remembered = { health: { reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 }, at: clock.getTime() };
    // The row at the same T (noteCheck wrote both): the remembered one, which knows more.
    expect(targets.get(t.id)!.lastCheckAt).toBe(clock.toISOString());
    expect(service.knownHealth(t.id)).toEqual(remembered);
    // A run reached it a second later and wrote that straight into the store: the row is newer and wins.
    const later = new Date(clock.getTime() + 1_000);
    targets.recordCheck(t.id, { kind: 'reachable', freeBytes: 5_000, totalBytes: 9_000 }, later.toISOString());
    expect(service.knownHealth(t.id)).toEqual({ health: { reachable: true, freeBytes: 5_000, totalBytes: 9_000 }, at: later.getTime() });

    // Remembered later than the row: the remembered one.
    minutes(10);
    await service.check(t.id);
    const now = { health: { reachable: true, freeBytes: 820e9, totalBytes: 1e12 }, at: clock.getTime() };
    expect(service.knownHealth(t.id)).toEqual(now);
    targets.recordCheck(t.id, { kind: 'unreachable' }, new Date(clock.getTime() - 1_000).toISOString());
    expect(service.knownHealth(t.id)).toEqual(now);
  });

  it('what is remembered goes when the target is removed', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    const service = serviceNow();
    await service.check(t.id);
    expect(service.knownHealth(t.id)).not.toBeNull();
    service.remove(t.id);
    expect(service.knownHealth(t.id)).toBeNull();
  });
});

describe('a check tells the pages only what changed (Etappe 13, A2)', () => {
  let clock: Date;
  const minutes = (n: number): void => {
    clock = new Date(clock.getTime() + n * 60_000);
  };
  let emit: Mock<(event: ServerEvent) => void>;
  let service: TargetService;
  const told = (): number => emit.mock.calls.length;

  beforeEach(() => {
    clock = new Date(2026, 11, 14, 12, 0);
    emit = vi.fn();
    service = serviceWith({ now: () => clock, events: { emit } });
  });

  const space = (freeBytes: number, totalBytes = 1e12): void => {
    rclone.about.mockResolvedValue({ totalBytes, usedBytes: totalBytes - freeBytes, freeBytes });
  };

  it('the same answer again, or a few bytes more or less, says nothing; a changed whole percent says changed once', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    space(820e9);
    // The first check: the space is known now.
    await service.checkShared(t.id);
    expect(told()).toBe(1);
    expect(emit).toHaveBeenLastCalledWith({ type: 'changed', what: 'overview' });
    // The same again a minute later: only lastCheckAt and checkedAt are new.
    minutes(1);
    await service.checkShared(t.id);
    expect(targets.get(t.id)).toMatchObject({ lastCheckAt: clock.toISOString(), checkedAt: clock.toISOString() });
    expect(told()).toBe(1);
    // A few megabytes: still „82 % voll, frei 820 GB von 1 TB“.
    minutes(1);
    space(820.004e9);
    await service.checkShared(t.id);
    expect(told()).toBe(1);
    // One percent more full.
    minutes(1);
    space(810e9);
    await service.checkShared(t.id);
    expect(told()).toBe(2);
    // The free space as the overview writes it („frei 812 GB“), the whole percent the same (19 %).
    minutes(1);
    space(812e9);
    await service.checkShared(t.id);
    expect(told()).toBe(3);
  });

  it('reachable to not reachable, a new problem, and back each say changed once; counting checks below the box says nothing', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    await service.checkShared(t.id);
    expect(told()).toBe(1);
    // Reachable → not reachable.
    minutes(1);
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'other', 1, HANDSHAKE_DROPPED));
    await service.checkShared(t.id);
    expect(told()).toBe(2);
    // A second miss within half an hour: counted in the store, but the status box shows nothing new.
    minutes(1);
    await service.checkShared(t.id);
    expect(targets.get(t.id)!.unreachableChecks).toBe(2);
    expect(told()).toBe(2);
    // Half an hour after the first: the box says target_unreachable now.
    minutes(29);
    await service.checkShared(t.id);
    expect(reachReasonOf(targets.get(t.id)!, clock)).toMatchObject({ code: 'target_unreachable' });
    expect(told()).toBe(3);
    // Once more: counted, nothing new shown.
    minutes(1);
    await service.checkShared(t.id);
    expect(targets.get(t.id)!.unreachableChecks).toBe(4);
    expect(told()).toBe(3);
    // A new reachProblem: the login is refused.
    minutes(1);
    restic.repositoryId.mockRejectedValue(new ResticError('cat config', 'other', 1, 'ssh: handshake failed: ssh: unable to authenticate'));
    await service.checkShared(t.id);
    expect(targets.get(t.id)!.reachProblem).toBe('auth');
    expect(told()).toBe(4);
    // Not reachable → reachable.
    minutes(1);
    restic.repositoryId.mockResolvedValue(REPO_ID);
    await service.checkShared(t.id);
    expect(told()).toBe(5);
  });

  it('almost full that comes or goes says changed, also when the whole percent stays', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    // 100.4 GB of 1 TB free: „90 % voll, frei 100 GB von 1 TB“, not almost full (less than 10 % free).
    space(100.4e9);
    await service.checkShared(t.id);
    expect(told()).toBe(1);
    // 99.6 GB free: the same sentence, but almost full now.
    minutes(1);
    space(99.6e9);
    await service.checkShared(t.id);
    expect(told()).toBe(2);
    minutes(1);
    space(100.4e9);
    await service.checkShared(t.id);
    expect(told()).toBe(3);
  });

  it('a sign-in found expired in the check says changed, though the store had it set before the check was noted', async () => {
    const t = targets.add({
      name: 'OneDrive', kind: 'onedrive', repoId: REPO_ID, settings: { path: 'U', driveId: 'abc123', driveType: 'personal' }, signin: 'ok',
    });
    targetSecrets.write(t.id, 'rclone.conf', '[ziel]\ntype = onedrive\ntoken = {"access_token":"a"}\ndrive_id = abc123\ndrive_type = personal\n');
    await service.checkShared(t.id);
    expect(told()).toBe(1);
    minutes(1);
    rclone.about.mockRejectedValue(new RcloneError('rclone about', 'signin_expired', 1, "couldn't fetch token: invalid_grant: maybe token expired?"));
    await service.checkShared(t.id);
    expect(targets.get(t.id)!.signin).toBe('expired');
    expect(told()).toBe(2);
  });

  it('a check inside a work never says changed, whatever it changed', async () => {
    const t = remoteTarget('Storage Box', { repoId: REPO_ID });
    await service.check(t.id, new AbortController().signal);
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, HANDSHAKE_DROPPED));
    await service.check(t.id, new AbortController().signal, { limit: 'runCheck' });
    expect(targets.get(t.id)!.reachProblem).toBe('unreachable');
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('changeAccess (Etappe 8, „Zugang ändern“)', () => {
  const NEW_PASSWORD = 'test-passwort-123';
  const NEW_OBSCURED = 'VERSCHLEIERT-neu-2';
  const OLD_OBSCURED = 'VERSCHLEIERT-alt-1';
  const PUBLIC_LINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHtestschluessel unraid-backup';
  const TARGET_THERE: RemoteEntry[] = [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }];
  const LOGON = 'couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.';
  const SIGNATURE = 'The request signature we calculated does not match the signature you provided. Check your key and signing method.';
  const NEW_KEY = { accessKeyId: 'UBTESTKENNUNG0000002', secretAccessKey: 'test-schluessel-abc-0123456789' };
  const OLD_KEY = { accessKeyId: 'UBTESTKENNUNG0000001', secretAccessKey: 'test-schluessel-alt-0123456789' };
  const never = (): AbortSignal => new AbortController().signal;

  /** Every file of secrets/targets/<id> with its content: what „no file changed" compares. */
  function filesOf(id: string): Record<string, string> {
    const dir = targetSecrets.dir(id);
    return Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
  }

  /** Each target of a test a name and an id of its own. */
  let made = 0;
  const nameOf = (base: string): string => `${base} ${++made}`;

  /** The change of `t` as the route calls it; restic reads the id of `t` unless a test says otherwise first. */
  function changeOf(t: Target, body: unknown, service = serviceWith()) {
    restic.repositoryId.mockResolvedValue(t.repoId);
    return service.changeAccess(t.id, body, never());
  }

  /** A Storage Box or SFTP target as addRemote leaves it, with its known_hosts, by key (its key files) or by password. */
  function sftpTarget(auth: 'key' | 'password', kind: 'storagebox' | 'sftp' = 'storagebox'): Target {
    const id = randomUUID();
    const t = targets.add({
      id, name: nameOf(kind === 'sftp' ? 'SFTP' : 'Storage Box'), kind, repoId: newRepoId(),
      settings: { ...settingsOf(BOX), port: kind === 'sftp' ? 22 : 23, auth }, uploadLimitMbit: 20,
    });
    targetSecrets.write(id, 'known_hosts', HOST_KEYS);
    const section = { type: 'sftp' as const, host: BOX.host, port: kind === 'sftp' ? 22 : 23, user: BOX.user, knownHostsFile: targetSecrets.file(id, 'known_hosts') };
    if (auth === 'key') {
      targetSecrets.write(id, 'ssh-key', '-----BEGIN PRIVATE KEY-----\ntest-schluessel-abc\n-----END PRIVATE KEY-----\n');
      targetSecrets.write(id, 'ssh-key.pub', `${PUBLIC_LINE}\n`);
      targetSecrets.write(id, 'rclone.conf', renderConfig({ [REMOTE]: { ...section, keyFile: targetSecrets.file(id, 'ssh-key') } }));
    } else {
      targetSecrets.write(id, 'rclone.conf', renderConfig({ [REMOTE]: { ...section, obscuredPass: OLD_OBSCURED } }));
    }
    return t;
  }

  function nasTarget(): Target {
    const t = targets.add({
      name: nameOf('NAS'), kind: 'nas', repoId: newRepoId(), settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    targetSecrets.write(t.id, 'rclone.conf', `[ziel]\ntype = smb\nhost = nas.fritz.box\nuser = unraid-app\npass = ${OLD_OBSCURED}\nport = 445\n`);
    return t;
  }

  function s3Target(): Target {
    const t = targets.add({
      name: nameOf('S3'), kind: 's3', repoId: newRepoId(), uploadLimitMbit: null,
      settings: { provider: 'other', endpoint: 's3.example.test', region: 'us-east-1', bucket: 'ub-test-bucket', path: 'unraid-backup', bucketLookup: 'auto' },
    });
    targetSecrets.write(t.id, 's3.json', JSON.stringify(OLD_KEY));
    return t;
  }

  /** The login and the folder: the target is there. */
  function targetThere(): void {
    rclone.lsjson.mockResolvedValue(TARGET_THERE);
  }

  beforeEach(() => {
    rclone.obscure.mockResolvedValue(NEW_OBSCURED);
    targetThere();
  });

  it('storagebox and sftp with password: the new rclone.conf, settings.user and recordCheck reachable', async () => {
    for (const kind of ['storagebox', 'sftp'] as const) {
      const t = sftpTarget('password', kind);
      targets.recordCheck(t.id, { kind: 'refused', problem: 'auth' }, new Date(2026, 11, 10, 3, 0).toISOString());
      expect(targets.get(t.id)!.reachProblem).toBe('auth');
      const before = filesOf(t.id);
      const done = await changeOf(t, { kind, user: 'u654321', password: NEW_PASSWORD });
      expect(done).toMatchObject({ keyFallback: false, userChanged: true });
      expect(done.target.settings).toEqual({ ...settingsOf(BOX), port: kind === 'sftp' ? 22 : 23, user: 'u654321', auth: 'password' });
      expect(targets.get(t.id)!.settings).toEqual(done.target.settings);
      const conf = parseConfig(targetSecrets.read(t.id, 'rclone.conf')!).ziel!;
      expect(conf).toMatchObject({
        type: 'sftp', host: BOX.host, user: 'u654321', pass: NEW_OBSCURED, known_hosts_file: targetSecrets.file(t.id, 'known_hosts'),
      });
      expect(rclone.obscure).toHaveBeenLastCalledWith(NEW_PASSWORD, expect.any(AbortSignal));
      // Only rclone.conf changed.
      const after = filesOf(t.id);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      expect(after['known_hosts']).toBe(before['known_hosts']);
      expect(after['rclone.conf']).not.toBe(before['rclone.conf']);
      // recordCheck reachable: the reason target_refused ends.
      expect(targets.get(t.id)).toMatchObject({ reachProblem: null, unreachableSince: null });
      // One login, then the proof with the staged file and the backup password; nothing written at the server.
      expect(rclone.lsjson).toHaveBeenLastCalledWith(expect.stringContaining(path.join('secrets', 'tmp')), BOX.path, expect.any(AbortSignal));
      expect(restic.repositoryId).toHaveBeenLastCalledWith(
        expect.objectContaining({ location: `rclone:ziel:${BOX.path}`, passwordFile: secrets.backupPasswordFile() }), expect.any(AbortSignal),
      );
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(rclone.rcat).not.toHaveBeenCalled();
      expect(JSON.stringify(db.prepare('select * from targets').all())).not.toContain(NEW_PASSWORD);
    }
  });

  it('a new access drops what the last check found (Etappe 13, A1): knownHealth is what the store holds now', async () => {
    const t = sftpTarget('password');
    const service = serviceWith();
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, 'ssh: handshake failed: ssh: unable to authenticate'));
    await service.check(t.id);
    expect(service.knownHealth(t.id)?.health).toMatchObject({ reachable: false, problem: 'auth_failed' });
    await changeOf(t, { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD }, service);
    expect(service.knownHealth(t.id)?.health).toEqual({ reachable: true, freeBytes: null, totalBytes: null });
  });

  it('nas: rclone.conf and settings.user, exactly one login, and forgetRefusal', async () => {
    const t = nasTarget();
    // The device refused the old password at a check of the list: the next check waits the pause out.
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, LOGON));
    expect(await serviceWith().check(t.id)).toMatchObject({ reachable: false });
    expect(rclone.about).toHaveBeenCalledOnce();
    const service = serviceWith();
    const done = await changeOf(t, { kind: 'nas', user: 'neuer-benutzer', password: NEW_PASSWORD }, service);
    expect(done).toMatchObject({ keyFallback: false, userChanged: true });
    expect(targets.get(t.id)!.settings).toEqual({ host: 'nas.fritz.box', port: 445, share: 'backup', user: 'neuer-benutzer', path: 'unraid-backup' });
    expect(targetSecrets.read(t.id, 'rclone.conf')).toBe(
      `[ziel]\ntype = smb\nhost = nas.fritz.box\nuser = neuer-benutzer\npass = ${NEW_OBSCURED}\nport = 445\n`,
    );
    // Exactly one login of rclone, with one try; then restic with the staged file.
    expect(rclone.lsjson).toHaveBeenCalledOnce();
    expect(rclone.lsjson.mock.calls[0]![3]).toEqual({ quick: true });
    expect(restic.repositoryId).toHaveBeenCalledOnce();
    expect(restic.repositoryId.mock.calls[0]![0].env!.RCLONE_CONFIG).toBe(rclone.lsjson.mock.calls[0]![0]);
    // forgetRefusal: the next check of the list asks the device at once.
    expect(await service.check(t.id)).toMatchObject({ reachable: true });
    expect(rclone.about).toHaveBeenCalledTimes(2);
  });

  it('s3: only s3.json changes', async () => {
    const t = s3Target();
    const settings = targets.get(t.id)!.settings;
    rclone.lsjson.mockResolvedValue([]);
    const done = await changeOf(t, { kind: 's3', ...NEW_KEY });
    expect(done).toMatchObject({ keyFallback: false, userChanged: false });
    expect(filesOf(t.id)).toEqual({ 's3.json': JSON.stringify(NEW_KEY) });
    expect(targets.get(t.id)!.settings).toEqual(settings);
    // The proof with the new key, ended at the first retry.
    expect(restic.repositoryId).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ env: { AWS_ACCESS_KEY_ID: NEW_KEY.accessKeyId, AWS_SECRET_ACCESS_KEY: NEW_KEY.secretAccessKey, AWS_DEFAULT_REGION: 'us-east-1' } }),
      expect.any(AbortSignal), { endAtRetry: expect.any(Function) },
    );
    expect(JSON.stringify(db.prepare('select * from targets').all())).not.toContain(NEW_KEY.secretAccessKey);
  });

  it('a refused login answers the code of the kind and no file in secrets/targets/<id> changed', async () => {
    const cases: [Target, Record<string, unknown>, () => void, string][] = [
      [sftpTarget('password'), { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD },
        () => rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'auth_failed', 1, `pass = ${NEW_OBSCURED}`)), 'target_auth_failed'],
      [sftpTarget('password', 'sftp'), { kind: 'sftp', user: BOX.user, password: NEW_PASSWORD },
        () => rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'host_key_changed', 1, '')), 'target_host_key_changed'],
      [nasTarget(), { kind: 'nas', user: 'u2', password: NEW_PASSWORD },
        () => rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, LOGON)), 'nas_logon_refused'],
      [s3Target(), { kind: 's3', ...NEW_KEY },
        () => rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, `StatusCode: 403, ${SIGNATURE}`)), 's3_key_refused'],
    ];
    for (const [t, body, refuse, code] of cases) {
      const before = filesOf(t.id);
      const settings = targets.get(t.id)!.settings;
      refuse();
      const err = await changeOf(t, body).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code });
      expect(filesOf(t.id)).toEqual(before);
      expect(targets.get(t.id)!.settings).toEqual(settings);
      expect(JSON.stringify(err)).not.toContain(NEW_PASSWORD);
    }
    // A refused login: restic was never asked.
    expect(restic.repositoryId).not.toHaveBeenCalled();
  });

  it('another repository id, wrong_password and no repository are access_other_target, and no file in secrets/targets/<id> changed', async () => {
    const failures: [string, () => void][] = [
      ['another id', () => restic.repositoryId.mockResolvedValueOnce('b'.repeat(64))],
      ['wrong_password', () => restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'wrong_password', 12, 'wrong password'))],
      ['no repository', () => restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'repo_missing', 10, 'repository does not exist'))],
    ];
    for (const [t, body] of [
      [sftpTarget('password'), { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD }],
      [sftpTarget('key', 'sftp'), { kind: 'sftp', user: BOX.user, password: NEW_PASSWORD }],
      [nasTarget(), { kind: 'nas', user: 'unraid-app', password: NEW_PASSWORD }],
      [s3Target(), { kind: 's3', ...NEW_KEY }],
    ] as [Target, Record<string, unknown>][]) {
      rclone.lsjson.mockResolvedValue(t.kind === 's3' ? [] : TARGET_THERE);
      for (const [why, fail] of failures) {
        const before = filesOf(t.id);
        fail();
        const err = await changeOf(t, body).catch((e: unknown) => e);
        expect(err, `${t.kind}: ${why}`).toMatchObject({ name: 'TargetError', code: 'access_other_target' });
        expect(filesOf(t.id)).toEqual(before);
      }
    }
    // Over SFTP and at a NAS a folder without a target is no backup either; restic is not asked then.
    const t = sftpTarget('password');
    const calls = restic.repositoryId.mock.calls.length;
    rclone.lsjson.mockResolvedValueOnce(null);
    await expect(changeOf(t, { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD }))
      .rejects.toMatchObject({ code: 'access_other_target' });
    expect(restic.repositoryId.mock.calls.length).toBe(calls);
    // Nothing at the server: the key of an account that holds another backup is never deposited.
    expect(rclone.rcat).not.toHaveBeenCalled();
    expect(rclone.mkdir).not.toHaveBeenCalled();
  });

  // Prüfung R1 M1: a passing fault after the login is no other backup; the kind's „nicht erreichbar".
  it('any other refusal of restic in the proof is the unreachable code of the kind, and nothing is stored', async () => {
    const DETAIL = 'Fatal: unable to open repository at rclone:ziel:unraid-backup: connection reset by peer, StatusCode: 503 SlowDown';
    for (const [t, body, code] of [
      [sftpTarget('password'), { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD }, 'remote_unreachable'],
      [sftpTarget('key', 'sftp'), { kind: 'sftp', user: 'u654321', password: NEW_PASSWORD }, 'remote_unreachable'],
      [nasTarget(), { kind: 'nas', user: 'neuer-benutzer', password: NEW_PASSWORD }, 'nas_unreachable'],
      [s3Target(), { kind: 's3', ...NEW_KEY }, 's3_unreachable'],
    ] as [Target, Record<string, unknown>, string][]) {
      rclone.lsjson.mockResolvedValue(t.kind === 's3' ? [] : TARGET_THERE);
      for (const kind of ['other', 'killed', 'locked'] as const) {
        const before = filesOf(t.id);
        const settings = targets.get(t.id)!.settings;
        restic.repositoryId.mockReset();
        restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', kind, 1, DETAIL));
        const err = await serviceWith().changeAccess(t.id, body, never()).catch((e: unknown) => e);
        expect(err, `${t.kind}: ${kind}`).toBeInstanceOf(TargetError);
        expect(err, `${t.kind}: ${kind}`).toMatchObject({ code });
        expect(JSON.stringify(err)).not.toContain('SlowDown');
        expect(String(err)).not.toContain('SlowDown');
        expect(filesOf(t.id)).toEqual(before);
        expect(targets.get(t.id)!.settings).toEqual(settings);
        expect(leftIn('tmp')).toEqual([]);
      }
    }
    expect(rclone.rcat).not.toHaveBeenCalled();
  });

  // Prüfung R1 I1: the server refuses the connection or its name does not resolve: not reachable, not a set-up error.
  it('a login over SFTP that cannot connect is remote_unreachable, without the text of rclone', async () => {
    for (const detail of [
      'couldn\'t connect SSH: dial tcp 127.0.0.1:23: connect: connection refused',
      'couldn\'t connect SSH: dial tcp: lookup box.example.test: no such host',
    ]) {
      const t = sftpTarget('password');
      const before = filesOf(t.id);
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, detail));
      const err = await changeOf(t, { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'remote_unreachable' });
      expect(`${String(err)} ${JSON.stringify(err)}`).not.toMatch(/dial tcp|127\.0\.0\.1|no such host/);
      expect(filesOf(t.id)).toEqual(before);
    }
    expect(restic.repositoryId).not.toHaveBeenCalled();
  });

  // Prüfung R1 M6: removed in a second tab while the proof runs.
  it('a target removed while its access changes ends with not_found, and its secrets folder is not made again', async () => {
    for (const [t, body] of [
      [sftpTarget('password'), { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD }],
      [nasTarget(), { kind: 'nas', user: 'neuer-benutzer', password: NEW_PASSWORD }],
      [s3Target(), { kind: 's3', ...NEW_KEY }],
    ] as [Target, Record<string, unknown>][]) {
      rclone.lsjson.mockResolvedValue(t.kind === 's3' ? [] : TARGET_THERE);
      const service = serviceWith();
      restic.repositoryId.mockReset();
      restic.repositoryId.mockImplementationOnce(async () => {
        service.remove(t.id);
        return t.repoId;
      });
      const err = await service.changeAccess(t.id, body, never()).catch((e: unknown) => e);
      expect(err, t.kind).toBeInstanceOf(TargetError);
      expect(err, t.kind).toMatchObject({ code: 'not_found' });
      expect(targets.get(t.id)).toBeNull();
      expect(fs.existsSync(targetSecrets.dir(t.id)), t.kind).toBe(false);
      expect(leftIn('tmp')).toEqual([]);
    }
  });

  it('the work folder below secrets/tmp is gone after success and after each failure', async () => {
    const t = sftpTarget('key');
    const body = { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD };
    const seen: string[] = [];
    rclone.lsjson.mockImplementation(async (conf) => {
      seen.push(path.dirname(conf));
      return TARGET_THERE;
    });
    await changeOf(t, body);
    expect(leftIn('tmp')).toEqual([]);
    rclone.lsjson.mockImplementationOnce(async (conf) => {
      seen.push(path.dirname(conf));
      throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
    });
    await expect(changeOf(t, body)).rejects.toMatchObject({ code: 'target_auth_failed' });
    expect(leftIn('tmp')).toEqual([]);
    restic.repositoryId.mockResolvedValueOnce('b'.repeat(64));
    await expect(changeOf(t, body)).rejects.toMatchObject({ code: 'access_other_target' });
    expect(leftIn('tmp')).toEqual([]);
    // A limit that strikes: thrown on as it is, without the program's text.
    restic.repositoryId.mockImplementationOnce(timesOut('cat config'));
    const timed = await changeOf(t, body, serviceWith({ limits: LIMITS_50 })).catch((e: unknown) => e);
    expect(timed).toMatchObject({ name: 'ResticError', kind: 'timed_out', detail: '' });
    expect(leftIn('tmp')).toEqual([]);
    // An unexpected throw.
    rclone.obscure.mockRejectedValueOnce(new RcloneError('rclone obscure', 'other', 1, NEW_PASSWORD));
    const thrown = await changeOf(t, body).catch((e: unknown) => e);
    expect(thrown).toMatchObject({ name: 'RcloneError', detail: '' });
    expect(JSON.stringify(thrown)).not.toContain(NEW_PASSWORD);
    expect(leftIn('tmp')).toEqual([]);
    // Every call worked in a folder of its own below secrets/tmp.
    expect(seen.length).toBeGreaterThan(3);
    for (const dir of seen) expect(path.dirname(dir)).toBe(path.join(configDir, 'secrets', 'tmp'));
  });

  describe('sftp with key', () => {
    const body = { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD };
    /** The config file of the target after the change, by key. */
    function expectByKey(t: Target): void {
      const conf = parseConfig(targetSecrets.read(t.id, 'rclone.conf')!).ziel!;
      expect(conf).toMatchObject({ user: BOX.user, key_file: targetSecrets.file(t.id, 'ssh-key'), known_hosts_file: targetSecrets.file(t.id, 'known_hosts') });
      expect(conf).not.toHaveProperty('pass');
      expect(targets.get(t.id)!.settings).toMatchObject({ auth: 'key' });
    }
    /** The listings by the key alone (the file names no password). */
    const byKeyCalls = (): string[] => rclone.lsjson.mock.calls.map((c) => c[0]).filter((conf) => !fs.existsSync(conf) || !fs.readFileSync(conf, 'utf8').includes('pass = '));

    it('sftp with key: the key works and stays; the key is missing and is appended; appending fails and it is keyFallback with auth password', async () => {
      // 1. The key works with the (new) user: it stays, nothing is written at the server.
      const works = sftpTarget('key');
      const keyBefore = targetSecrets.read(works.id, 'ssh-key');
      const first = await changeOf(works, body);
      expect(first.keyFallback).toBe(false);
      expectByKey(works);
      expect(targetSecrets.read(works.id, 'ssh-key')).toBe(keyBefore);
      expect(rclone.rcat).not.toHaveBeenCalled();

      // 2. The key is refused: the existing public key is appended to authorized_keys with the password, then the key alone logs in.
      const missing = sftpTarget('key');
      let deposited = false;
      rclone.lsjson.mockImplementation(async (conf, remotePath) => {
        if (remotePath === '.ssh') return null;
        const byPassword = fs.readFileSync(conf, 'utf8').includes('pass = ');
        if (!byPassword && !deposited) throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
        return TARGET_THERE;
      });
      rclone.cat.mockResolvedValueOnce('ssh-rsa AAAAB3 jemand\n');
      rclone.rcat.mockImplementationOnce(async () => {
        deposited = true;
      });
      const second = await changeOf(missing, body);
      expect(second.keyFallback).toBe(false);
      expect(rclone.rcat).toHaveBeenCalledExactlyOnceWith(
        expect.any(String), '.ssh/authorized_keys', `ssh-rsa AAAAB3 jemand\n${PUBLIC_LINE}\n`, expect.any(AbortSignal),
      );
      // The key pair stays the one the target had: no new one.
      expect(targetSecrets.read(missing.id, 'ssh-key.pub')).toBe(`${PUBLIC_LINE}\n`);
      expectByKey(missing);

      // 3. Appending fails: the login by password, keyFallback.
      const fails = sftpTarget('key');
      rclone.lsjson.mockImplementation(async (conf, remotePath) => {
        if (remotePath === '.ssh') return null;
        if (!fs.readFileSync(conf, 'utf8').includes('pass = ')) throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
        return TARGET_THERE;
      });
      rclone.rcat.mockRejectedValueOnce(new RcloneError('rclone rcat', 'other', 1, 'permission denied'));
      const third = await changeOf(fails, body);
      expect(third.keyFallback).toBe(true);
      expect(targets.get(fails.id)!.settings).toMatchObject({ auth: 'password' });
      const conf = parseConfig(targetSecrets.read(fails.id, 'rclone.conf')!).ziel!;
      expect(conf).toMatchObject({ pass: NEW_OBSCURED, known_hosts_file: targetSecrets.file(fails.id, 'known_hosts') });
      expect(conf).not.toHaveProperty('key_file');
      expect(byKeyCalls().length).toBeGreaterThan(0);
    });

    it('a line already in authorized_keys is not written again; a server that stops answering ends the change', async () => {
      const t = sftpTarget('key');
      rclone.lsjson.mockImplementation(async (conf, remotePath) => {
        if (remotePath === '.ssh') return null;
        if (!fs.readFileSync(conf, 'utf8').includes('pass = ')) throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
        return TARGET_THERE;
      });
      rclone.cat.mockResolvedValueOnce(`${PUBLIC_LINE}\n`);
      expect((await changeOf(t, body)).keyFallback).toBe(true);
      expect(rclone.rcat).not.toHaveBeenCalled();
      // A target still by key whose server drops the connection while the key is put there.
      const other = sftpTarget('key');
      const before = filesOf(other.id);
      const settings = targets.get(other.id)!.settings;
      rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, HANDSHAKE_DROPPED));
      await expect(changeOf(other, body)).rejects.toMatchObject({ code: 'remote_unreachable' });
      expect(filesOf(other.id)).toEqual(before);
      expect(targets.get(other.id)!.settings).toEqual(settings);
    });
  });

  it('known_hosts is copied, never scanned', async () => {
    const t = sftpTarget('password');
    const staged: string[] = [];
    rclone.lsjson.mockImplementation(async (conf) => {
      const knownHosts = parseConfig(fs.readFileSync(conf, 'utf8')).ziel!.known_hosts_file!;
      staged.push(knownHosts);
      expect(fs.readFileSync(knownHosts, 'utf8')).toBe(HOST_KEYS);
      return TARGET_THERE;
    });
    await changeOf(t, { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD });
    expect(scanHostKeys).not.toHaveBeenCalled();
    // The copy lay in the folder of the call; the target's file is the same as before.
    expect(path.dirname(path.dirname(staged[0]!))).toBe(path.join(configDir, 'secrets', 'tmp'));
    expect(targetSecrets.read(t.id, 'known_hosts')).toBe(HOST_KEYS);
  });

  it('userChanged only when the user differs', async () => {
    const t = sftpTarget('password');
    expect((await changeOf(t, { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD })).userChanged).toBe(false);
    expect((await changeOf(t, { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD })).userChanged).toBe(true);
    const n = nasTarget();
    expect((await changeOf(n, { kind: 'nas', user: 'unraid-app', password: NEW_PASSWORD })).userChanged).toBe(false);
  });

  it('local, usb, onedrive, gdrive and a kind other than the target\'s are invalid_input at kind', async () => {
    const local = targets.add({ name: 'Lokale Platte', kind: 'local', location: place, repoId: REPO_ID });
    const usb = targets.add({ name: 'USB', kind: 'usb', location: path.join(dataRoot, 'disks', 'usb'), repoId: 'c'.repeat(64) });
    const onedrive = targets.add({ name: 'OneDrive', kind: 'onedrive', repoId: 'd'.repeat(64), settings: { path: 'b', driveId: 'x', driveType: 'personal' } });
    const gdrive = targets.add({ name: 'Google', kind: 'gdrive', repoId: 'e'.repeat(64), settings: { path: 'b' } });
    for (const t of [local, usb, onedrive, gdrive]) {
      expect(() => serviceWith().accessChangeOf(t.id, { kind: t.kind, user: 'u', password: NEW_PASSWORD }))
        .toThrow(expect.objectContaining({ code: 'invalid_input', field: 'kind' }));
    }
    const box = sftpTarget('password');
    for (const kind of ['sftp', 'nas', 's3', undefined, 7]) {
      await expect(changeOf(box, { kind, user: BOX.user, password: NEW_PASSWORD }))
        .rejects.toMatchObject({ code: 'invalid_input', field: 'kind' });
    }
    // The fields by the rules of the set-up: a user that is none, a password missing or too long, a key with a space.
    const refused = (id: string, body: unknown) => {
      try {
        serviceWith().accessChangeOf(id, body);
      } catch (err) {
        return err;
      }
      return null;
    };
    expect(refused(box.id, { kind: 'storagebox', user: 'mit leerzeichen', password: NEW_PASSWORD })).toMatchObject({ field: 'user' });
    expect(refused(box.id, { kind: 'storagebox', user: BOX.user })).toMatchObject({ field: 'password' });
    expect(refused(box.id, { kind: 'storagebox', user: BOX.user, password: 'x'.repeat(1025) })).toMatchObject({ field: 'password' });
    expect(refused(nasTarget().id, { kind: 'nas', user: '', password: NEW_PASSWORD })).toMatchObject({ field: 'user' });
    const s3 = s3Target();
    expect(refused(s3.id, { kind: 's3', accessKeyId: 'mit leer', secretAccessKey: 'x' })).toMatchObject({ field: 'accessKeyId' });
    expect(refused(s3.id, { kind: 's3', accessKeyId: NEW_KEY.accessKeyId, secretAccessKey: 'y'.repeat(257) })).toMatchObject({ field: 'secretAccessKey' });
    expect(refused(randomUUID(), { kind: 's3' })).toMatchObject({ code: 'not_found' });
    // Nothing was called, nothing written.
    expect(rclone.obscure).not.toHaveBeenCalled();
    expect(rclone.lsjson).not.toHaveBeenCalled();
    expect(leftIn('tmp')).toEqual([]);
  });

  it('without a backup password backup_password_required', async () => {
    const t = sftpTarget('password');
    const before = filesOf(t.id);
    vi.spyOn(secrets, 'hasBackupPassword').mockReturnValue(false);
    await expect(changeOf(t, { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD }))
      .rejects.toMatchObject({ code: 'backup_password_required' });
    // A field that does not fit is told first.
    expect(() => serviceWith().accessChangeOf(t.id, { kind: 'storagebox', user: BOX.user })).toThrow(expect.objectContaining({ field: 'password' }));
    expect(rclone.lsjson).not.toHaveBeenCalled();
    expect(filesOf(t.id)).toEqual(before);
  });

  it('a taken-over target changes its access and nothing is written at the target', async () => {
    const t = sftpTarget('key');
    targets.takenOver(t.id, new Date(2026, 11, 9, 2, 0).toISOString(), 'install-b');
    // The key no longer gets in: with a target taken over, the app puts nothing into authorized_keys.
    rclone.lsjson.mockImplementation(async (conf) => {
      if (!fs.readFileSync(conf, 'utf8').includes('pass = ')) throw new RcloneError('rclone lsjson', 'auth_failed', 1, '');
      return TARGET_THERE;
    });
    const done = await changeOf(t, { kind: 'storagebox', user: BOX.user, password: NEW_PASSWORD });
    expect(done.keyFallback).toBe(true);
    expect(done.target.takenOverAt).not.toBeNull();
    expect(parseConfig(targetSecrets.read(t.id, 'rclone.conf')!).ziel).toMatchObject({ pass: NEW_OBSCURED });
    expect(rclone.mkdir).not.toHaveBeenCalled();
    expect(rclone.rcat).not.toHaveBeenCalled();
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.addKey).not.toHaveBeenCalled();
    // An S3 target taken over: the key changes, restic only reads.
    const s3 = s3Target();
    targets.takenOver(s3.id, new Date(2026, 11, 9, 2, 0).toISOString(), 'install-b');
    rclone.lsjson.mockResolvedValue([]);
    await changeOf(s3, { kind: 's3', ...NEW_KEY });
    expect(targetSecrets.read(s3.id, 's3.json')).toBe(JSON.stringify(NEW_KEY));
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.addKey).not.toHaveBeenCalled();
  });
});
