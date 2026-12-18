import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import type { Target } from '../store/targets.ts';
import { createEmergencyKeyPutBack, PutBackError } from './put-back.ts';
import { generateEmergencyKey, SecretStore } from './store.ts';
import { TargetSecrets } from './targets.ts';

// Etappe 8 (Design 4.5): the put-back with the real restic at two local targets, each made as the app makes one (the
// backup password, then the emergency key added), below the temp folder.

const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const NOW = new Date(2026, 11, 10, 22, 15, 30);

describe('the key put back at real targets', () => {
  let tmp: string;
  let configDir: string;
  let secrets: SecretStore;
  let client: ResticClient;
  let key: string;
  let targets: Target[];
  let lines: string[];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'put-back-int-'));
    configDir = path.join(tmp, 'config');
    secrets = new SecretStore(configDir);
    key = secrets.emergencyKey();
    secrets.setBackupPassword('test-passwort-123');
    client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(configDir, 'cache') });
    targets = [];
    for (const [n, id] of IDS.entries()) {
      const location = path.join(tmp, `ziel-${n}`);
      const repo = { location, passwordFile: secrets.backupPasswordFile() };
      await client.init(repo);
      await client.addKey(repo, secrets.emergencyKeyFile());
      targets.push({
        id, name: `Ziel ${n}`, kind: 'local', location, repoId: await client.repositoryId(repo), emergencyKeyPending: false,
      } as Target);
    }
  }, 120_000);
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    lines = [];
    // The key file is gone, as on the owner's server; everything else of the secrets folder stays.
    for (const name of fs.readdirSync(path.join(configDir, 'secrets'))) {
      if (name.startsWith('emergency-key')) fs.rmSync(path.join(configDir, 'secrets', name), { recursive: true, force: true });
    }
  });

  function putBack() {
    return createEmergencyKeyPutBack({
      targets: { list: () => targets },
      secrets,
      restic: client,
      access: (target) => ({ location: target.location, passwordFile: secrets.backupPasswordFile() }),
      targetSecrets: new TargetSecrets(configDir),
      log: (line) => lines.push(line),
      // Only folders here, no NAS.
      nasReachable: async () => true,
    });
  }

  const keyFile = () => path.join(configDir, 'secrets', 'emergency-key');
  const tmpEntries = () => {
    const dir = path.join(configDir, 'secrets', 'tmp');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  it('the right key comes back, both proven', async () => {
    // Typed as from the printout: the route normalizes it, the store keeps the clean form.
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 2, unreachable: 0 });
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    expect(secrets.emergencyKey()).toBe(key);
    expect(tmpEntries()).toEqual([]);
    expect(lines).toEqual(['Notfallschlüssel zurückgelegt, an 2 Zielen geprüft']);
    // The file put back opens both targets, as before.
    for (const target of targets) {
      await expect(client.repositoryId({ location: target.location, passwordFile: secrets.emergencyKeyFile() })).resolves.toBe(target.repoId);
    }
  }, 120_000);

  it('a wrong key is refused and the file stays missing', async () => {
    const wrong = generateEmergencyKey();
    let error: unknown = null;
    try {
      await putBack().putBack(wrong, NOW);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PutBackError);
    expect((error as PutBackError).code).toBe('emergency_key_wrong');
    expect((error as Error).message).not.toContain(wrong);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(secrets.emergencyKeyState()).toBe('missing');
    expect(tmpEntries()).toEqual([]);
    for (const line of lines) expect(line).not.toContain(wrong);
  }, 120_000);

  it('one target gone (folder renamed): unreachable 1', async () => {
    const gone = `${targets[1]!.location}-umbenannt`;
    fs.renameSync(targets[1]!.location, gone);
    try {
      await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 1, unreachable: 1 });
      expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
      expect(lines).toEqual([
        `Notfallschlüssel zurücklegen: Ziel ${IDS[1]} nicht geprüft (ResticError repo_missing)`,
        'Notfallschlüssel zurückgelegt, an 1 Zielen geprüft',
      ]);

      // Both gone: nothing proven, nothing stored.
      fs.rmSync(keyFile());
      const first = `${targets[0]!.location}-umbenannt`;
      fs.renameSync(targets[0]!.location, first);
      try {
        await expect(putBack().putBack(key, NOW)).rejects.toMatchObject({ code: 'emergency_key_unproven' });
        expect(fs.existsSync(keyFile())).toBe(false);
      } finally {
        fs.renameSync(first, targets[0]!.location);
      }
    } finally {
      fs.renameSync(gone, targets[1]!.location);
    }
  }, 120_000);

  it('a damaged file is set aside and the new one is there', async () => {
    fs.writeFileSync(keyFile(), 'kaputt\n');
    expect(secrets.emergencyKeyState()).toBe('damaged');
    await expect(putBack().putBack(key, NOW)).resolves.toEqual({ proven: 2, unreachable: 0 });
    expect(fs.readFileSync(path.join(configDir, 'secrets', 'emergency-key.damaged-20261210-221530'), 'utf8')).toBe('kaputt\n');
    expect(fs.readFileSync(keyFile(), 'utf8')).toBe(key);
    expect(secrets.emergencyKeyState()).toBe('ok');
  }, 120_000);
});
