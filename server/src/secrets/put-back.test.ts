import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testLimits } from '../limits.ts';
import { ResticError, type RepoAccess } from '../restic/client.ts';
import type { Target } from '../store/targets.ts';
import { createEmergencyKeyPutBack, type EmergencyKeyPutBackDeps, PutBackError } from './put-back.ts';
import { generateEmergencyKey, SecretStore } from './store.ts';
import { TargetSecrets } from './targets.ts';

// Etappe 8 (Design 4.2 Schritte 3, 5, 6; QD12 to QD14): the proof of a typed key at the targets, with restic as a stand-in.
// The real restic: put-back.int.test.ts.

const UUIDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];

/** A target as the store gives it, with what the proof reads. */
function target(n: number, over: Partial<Target> = {}): Target {
  return {
    id: UUIDS[n]!, name: `Ziel ${n}`, kind: 'local', location: `/mnt/disk1/ziel-${n}`, repoId: `${n}`.repeat(64),
    emergencyKeyPending: false, takenOverAt: null, takenOverBy: null, ...over,
  } as Target;
}

const NOW = new Date(2026, 11, 10, 22, 0, 0);

describe('createEmergencyKeyPutBack', () => {
  let dir: string;
  let secrets: SecretStore;
  let targets: Target[];
  let lines: string[];
  let key: string;
  let repositoryId: ReturnType<typeof vi.fn<(repo: RepoAccess, signal?: AbortSignal) => Promise<string>>>;
  let limitOf: ReturnType<typeof vi.fn<(call: string, kind: string) => number>>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'put-back-'));
    secrets = new SecretStore(dir);
    secrets.emergencyKey();
    secrets.setBackupPassword('test-passwort-123');
    key = generateEmergencyKey();
    fs.rmSync(path.join(dir, 'secrets', 'emergency-key'));
    targets = [];
    lines = [];
    repositoryId = vi.fn<(repo: RepoAccess, signal?: AbortSignal) => Promise<string>>();
    limitOf = vi.fn<(call: string, kind: string) => number>(() => 60_000);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function putBack(over: Partial<EmergencyKeyPutBackDeps> = {}) {
    return createEmergencyKeyPutBack({
      targets: { list: () => targets },
      secrets,
      restic: { repositoryId },
      // As the target service gives it: the place and the backup password; the proof puts its own file in.
      access: (t) => ({ location: t.location, passwordFile: secrets.backupPasswordFile() }),
      targetSecrets: new TargetSecrets(dir),
      limits: testLimits({ of: limitOf as never }),
      log: (line) => lines.push(line),
      nasReachable,
      ...over,
    });
  }

  let nasReachable: ReturnType<typeof vi.fn<(target: Target, signal?: AbortSignal) => Promise<boolean>>>;
  beforeEach(() => {
    nasReachable = vi.fn<(target: Target, signal?: AbortSignal) => Promise<boolean>>(async () => true);
  });

  /** The id the stand-in answers for each place, as restic would with the right key. */
  function answers(byLocation: Record<string, string | Error>): void {
    repositoryId.mockImplementation(async (repo) => {
      const answer = byLocation[repo.location];
      if (answer === undefined) throw new Error(`no answer for ${repo.location}`);
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }

  const keyFile = () => path.join(dir, 'secrets', 'emergency-key');
  const tmpEntries = () => (fs.existsSync(path.join(dir, 'secrets', 'tmp')) ? fs.readdirSync(path.join(dir, 'secrets', 'tmp')) : []);

  async function refusal(promise: Promise<unknown>): Promise<PutBackError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(PutBackError);
      return err as PutBackError;
    }
    throw new Error('no refusal');
  }

  it('every target without emergencyKeyPending is asked one after another, a taken-over one too', async () => {
    targets = [
      target(0),
      target(1, { emergencyKeyPending: true }),
      target(2, { takenOverAt: '2026-12-01T10:00:00.000Z', takenOverBy: 'anderer-server', kind: 'usb' }),
    ];
    let working = 0;
    let most = 0;
    repositoryId.mockImplementation(async (repo, signal) => {
      working += 1;
      most = Math.max(most, working);
      expect(signal).toBeInstanceOf(AbortSignal);
      await new Promise((resolve) => setTimeout(resolve, 5));
      working -= 1;
      return targets.find((t) => t.location === repo.location)!.repoId;
    });
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 2, unreachable: 0 });
    expect(repositoryId.mock.calls.map(([repo]) => repo.location)).toEqual(['/mnt/disk1/ziel-0', '/mnt/disk1/ziel-2']);
    expect(most).toBe(1);
    // Each in the limit of repositoryId for its kind.
    expect(limitOf.mock.calls).toEqual([['repositoryId', 'local'], ['repositoryId', 'usb']]);
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    expect(lines).toEqual(['Notfallschlüssel zurückgelegt, an 2 Zielen geprüft']);
  });

  it('the same repository id proves it', async () => {
    targets = [target(0), target(1)];
    // The second place holds another backup that this key happens to open: not proven there.
    answers({ '/mnt/disk1/ziel-0': targets[0]!.repoId, '/mnt/disk1/ziel-1': 'f'.repeat(64) });
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 1, unreachable: 1 });
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);

    // Another id at the only target: nothing proven, nothing stored.
    fs.rmSync(keyFile());
    targets = [target(1)];
    expect((await refusal(putBack().putBack(key, NOW))).code).toBe('emergency_key_unproven');
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  it('wrong_password at any target is emergency_key_wrong at once and nothing is stored', async () => {
    targets = [target(0), target(1), target(2)];
    answers({
      '/mnt/disk1/ziel-0': targets[0]!.repoId,
      '/mnt/disk1/ziel-1': new ResticError('cat config', 'wrong_password', 12, 'Fatal: wrong password or no key found'),
      '/mnt/disk1/ziel-2': targets[2]!.repoId,
    });
    const error = await refusal(putBack().putBack(key, NOW));
    expect(error.code).toBe('emergency_key_wrong');
    expect(error.message).not.toContain(key);
    // At once: the third target is never asked.
    expect(repositoryId).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(secrets.emergencyKeyState()).toBe('missing');

    // A damaged file stays where it is, under its name: it is set aside only after the proof.
    fs.writeFileSync(keyFile(), 'kaputt');
    expect((await refusal(putBack().putBack(key, NOW))).code).toBe('emergency_key_wrong');
    // Nothing set aside; the folder secrets/tmp stays, empty.
    expect(fs.readdirSync(path.join(dir, 'secrets')).sort()).toEqual(['backup-password', 'emergency-key', 'tmp']);
    expect(tmpEntries()).toEqual([]);
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe('kaputt');
    for (const line of lines) expect(line).not.toContain(key);
  });

  it('unreachable, a limit or any other error counts as unreachable', async () => {
    targets = [target(0), target(1, { kind: 'sftp' }), target(2), target(3)];
    limitOf.mockImplementation((_call, kind) => (kind === 'sftp' ? 20 : 60_000));
    repositoryId.mockImplementation(async (repo, signal) => {
      if (repo.location === '/mnt/disk1/ziel-0') throw new ResticError('cat config', 'repo_missing', 10, '');
      if (repo.location === '/mnt/disk1/ziel-1') {
        // A target that never answers: the limit ends it.
        return new Promise<string>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new ResticError('cat config', 'timed_out', null, '', 20)), { once: true });
        });
      }
      if (repo.location === '/mnt/disk1/ziel-2') throw new Error('etwas anderes');
      return targets[3]!.repoId;
    });
    // A target whose access cannot even be made (its settings do not fit) counts the same.
    const access = (t: Target): RepoAccess => {
      if (t.id === UUIDS[2]) throw new TypeError('No access for a target of kind local');
      return { location: t.location, passwordFile: secrets.backupPasswordFile() };
    };
    await expect(putBack({ access }).putBack(key, NOW)).resolves.toEqual({ proven: 1, unreachable: 3 });
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    // Each unreachable target in the log by its id and the name of the error only.
    expect(lines).toEqual([
      `Notfallschlüssel zurücklegen: Ziel ${UUIDS[0]} nicht geprüft (ResticError repo_missing)`,
      `Notfallschlüssel zurücklegen: Ziel ${UUIDS[1]} nicht geprüft (ResticError timed_out)`,
      `Notfallschlüssel zurücklegen: Ziel ${UUIDS[2]} nicht geprüft (TypeError)`,
      'Notfallschlüssel zurückgelegt, an 1 Zielen geprüft',
    ]);
  });

  // Prüfung M5: at a NAS or PC the proof costs at most the one failed login of the check, never rclone's retries.
  it('a NAS whose login is refused, in its refusal pause or not answered is unreachable, and restic is never started there', async () => {
    targets = [
      // The stored state says the login is refused: not even the check is asked.
      target(0, { kind: 'nas', location: 'nas:0', reachProblem: 'auth' }),
      // The check with one try of the login says no (refused, in the pause of a refusal, or no answer).
      target(1, { kind: 'nas', location: 'nas:1' }),
      target(2),
      // A NAS whose check gets through is asked with the key as every other target.
      target(3, { kind: 'nas', location: 'nas:3' }),
    ];
    nasReachable.mockImplementation(async (t) => t.id === UUIDS[3]);
    answers({ '/mnt/disk1/ziel-2': targets[2]!.repoId, 'nas:3': targets[3]!.repoId });
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 2, unreachable: 2 });
    expect(repositoryId.mock.calls.map(([repo]) => repo.location)).toEqual(['/mnt/disk1/ziel-2', 'nas:3']);
    expect(nasReachable.mock.calls.map(([t]) => t.id)).toEqual([UUIDS[1], UUIDS[3]]);
    // Only NAS targets are checked first; each check gets a signal.
    for (const [, signal] of nasReachable.mock.calls) expect(signal).toBeInstanceOf(AbortSignal);
    expect(lines).toContain(`Notfallschlüssel zurücklegen: Ziel ${UUIDS[0]} nicht geprüft (Anmeldung am NAS abgelehnt)`);
    expect(lines).toContain(`Notfallschlüssel zurücklegen: Ziel ${UUIDS[1]} nicht geprüft (NAS nicht erreichbar)`);

    // The NAS targets alone, none getting through: nothing proven, nothing stored, restic never started.
    fs.rmSync(keyFile());
    repositoryId.mockClear();
    nasReachable.mockResolvedValue(false);
    targets = [target(0, { kind: 'nas', location: 'nas:0', reachProblem: 'auth' }), target(1, { kind: 'nas', location: 'nas:1' })];
    expect((await refusal(putBack().putBack(key, NOW))).code).toBe('emergency_key_unproven');
    expect(repositoryId).not.toHaveBeenCalled();
    expect(fs.existsSync(keyFile())).toBe(false);

    // A check that throws counts the same, and restic is not started.
    nasReachable.mockRejectedValue(new Error('etwas anderes'));
    targets = [target(1, { kind: 'nas', location: 'nas:1' })];
    expect((await refusal(putBack().putBack(key, NOW))).code).toBe('emergency_key_unproven');
    expect(repositoryId).not.toHaveBeenCalled();
    expect(tmpEntries()).toEqual([]);
  });

  it('no target proven is emergency_key_unproven', async () => {
    targets = [target(0), target(1)];
    answers({
      '/mnt/disk1/ziel-0': new ResticError('cat config', 'other', 1, 'Fatal: unable to open repository'),
      '/mnt/disk1/ziel-1': new ResticError('cat config', 'timed_out', null, '', 60_000),
    });
    const error = await refusal(putBack().putBack(key, NOW));
    expect(error.code).toBe('emergency_key_unproven');
    expect(error.message).not.toContain(key);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(lines.filter((line) => line.startsWith('Notfallschlüssel zurückgelegt'))).toEqual([]);
  });

  it('no target, or only targets with the key pending: taken without proof (QD12)', async () => {
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 0, unreachable: 0 });
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    expect(lines).toEqual(['Notfallschlüssel zurückgelegt, an 0 Zielen geprüft']);

    fs.rmSync(keyFile());
    targets = [target(0, { emergencyKeyPending: true }), target(1, { emergencyKeyPending: true })];
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 0, unreachable: 0 });
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    expect(repositoryId).not.toHaveBeenCalled();
    // With the file in order there is nothing to put back, also without a target.
    expect((await refusal(putBack().putBack(generateEmergencyKey(), NOW))).code).toBe('emergency_key_present');
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
  });

  it('the key is never an argument of restic, and its file below secrets/tmp is gone after each outcome', async () => {
    targets = [target(0)];
    const seen: string[] = [];
    const outcomes: (string | Error)[] = [
      targets[0]!.repoId,
      new ResticError('cat config', 'wrong_password', 12, ''),
      new ResticError('cat config', 'other', 1, ''),
      new Error('etwas anderes'),
    ];
    for (const outcome of outcomes) {
      if (fs.existsSync(keyFile())) fs.rmSync(keyFile());
      repositoryId.mockImplementation(async (repo, signal) => {
        // Every argument as text: the key is in none of them, only in the file the access names.
        const text = JSON.stringify([repo, signal]);
        expect(text).not.toContain(key);
        expect(text).not.toContain(key.replaceAll('-', ''));
        const tmp = path.join(dir, 'secrets', 'tmp');
        expect(path.relative(tmp, repo.passwordFile).split(path.sep)).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'key']);
        expect(fs.readFileSync(repo.passwordFile, 'utf8')).toBe(key);
        if (process.platform !== 'win32') expect(fs.statSync(repo.passwordFile).mode & 0o777).toBe(0o600);
        seen.push(repo.passwordFile);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      });
      await putBack().putBack(key, NOW).catch(() => undefined);
      expect(tmpEntries()).toEqual([]);
    }
    // A new folder each time.
    expect(new Set(seen).size).toBe(outcomes.length);
    for (const line of lines) expect(line).not.toContain(key);
  });
});
