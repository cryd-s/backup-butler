import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import {
  BackupPasswordExistsError,
  EmergencyKeyMissingError,
  EmergencyKeyPresentError,
  generateEmergencyKey,
  InvalidBackupPasswordError,
  normalizeEmergencyKey,
  normalizeGroups,
  SecretStore,
} from './store.ts';

const KEY_FORMAT = /^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/;

describe('SecretStore', () => {
  let dir: string;
  let store: SecretStore;
  let binary: string;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
    store = new SecretStore(dir);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('touches no disk before the first write', () => {
    expect(store.hasBackupPassword()).toBe(false);
    store.backupPasswordFile();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('stores the backup password once', () => {
    expect(store.hasBackupPassword()).toBe(false);
    store.setBackupPassword('mein-backup-passwort');
    expect(store.hasBackupPassword()).toBe(true);
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('mein-backup-passwort');
    expect(() => store.setBackupPassword('ein-anderes-passwort')).toThrow(BackupPasswordExistsError);
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('mein-backup-passwort');
  });

  it('never overwrites an existing password file, whatever it holds', () => {
    fs.mkdirSync(path.join(dir, 'secrets'));
    fs.writeFileSync(store.backupPasswordFile(), '');
    expect(store.hasBackupPassword()).toBe(false);
    expect(() => store.setBackupPassword('ein-neues-passwort')).toThrow(BackupPasswordExistsError);
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('');
  });

  it.each([
    'kurz',
    'x'.repeat(257),
    'mit\numbruch-lang',
    'mit\rumbruch-lang',
    'mit\0nullbyte-lang',
    ' f\u00fchrendes-leerzeichen',
    'folgendes-leerzeichen ',
    '\tTab-am-Anfang-xx',
    'probe-passwort-xyz\u0085',
    '\u0085probe-passwort-xyz',
    'probe\u0085passwort-xyz',
    'probe\tpasswort-xyz',
    'probe\bpasswort-xyz',
    'probe\u001bpasswort-xyz',
    '\ufeffprobe-passwort-xyz',
    'probe-passwort-xyz\ufeff',
    'probe-passwort-xyz\u00a0',
    '\u2028probe-passwort-xyz',
    'probe-passwort-\ud800',
    42,
    null,
    undefined,
  ])('refuses %j', (pw) => {
    expect(() => store.setBackupPassword(pw as string)).toThrow(InvalidBackupPasswordError);
    expect(store.hasBackupPassword()).toBe(false);
  });

  it.each(['x'.repeat(10), 'x'.repeat(256), 'mein passwort', 'mein backup passwort', 'P\u00e4sse und W\u00f6rter 1'])('accepts %j', (pw) => {
    store.setBackupPassword(pw);
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe(pw);
  });

  it('counts the length like the account password, after NFC', () => {
    // 9 characters after NFC, 10 before
    expect(() => store.setBackupPassword('Wo\u0308rter123')).toThrow(InvalidBackupPasswordError);
    store.setBackupPassword('Wo\u0308rter1234'); // 10 after NFC
    expect(store.hasBackupPassword()).toBe(true);
  });

  it('does not put the password into the error message', () => {
    const secret = 'g'.repeat(257);
    try {
      store.setBackupPassword(secret);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidBackupPasswordError);
      expect((e as Error).message).not.toContain(secret);
      expect((e as Error).message).not.toContain('gggg');
    }
  });

  it('stores composed and decomposed umlauts alike', () => {
    store.setBackupPassword('Passwo\u0308rter-123');
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('Passw\u00f6rter-123');
  });

  it('makes the emergency key before it stores the password', () => {
    store.setBackupPassword('mein-backup-passwort');
    expect(fs.readFileSync(path.join(dir, 'secrets', 'emergency-key'), 'utf8')).toMatch(KEY_FORMAT);
  });

  it('creates one emergency key and keeps it', () => {
    const key = store.emergencyKey();
    expect(key).toMatch(KEY_FORMAT);
    expect(store.emergencyKey()).toBe(key);
    expect(new SecretStore(dir).emergencyKey()).toBe(key);
    expect(fs.readFileSync(store.emergencyKeyFile(), 'utf8')).toBe(key);
    expect(path.relative(dir, store.emergencyKeyFile()).split(path.sep)).toEqual(['secrets', 'emergency-key']);
    expect(path.relative(dir, store.backupPasswordFile()).split(path.sep)).toEqual(['secrets', 'backup-password']);
  });

  it('creates the key when only its file is asked for', () => {
    const file = new SecretStore(dir).emergencyKeyFile();
    expect(fs.readFileSync(file, 'utf8')).toMatch(KEY_FORMAT);
  });

  it('refuses a damaged key file and leaves it alone', () => {
    fs.mkdirSync(path.join(dir, 'secrets'));
    const file = path.join(dir, 'secrets', 'emergency-key');
    for (const content of ['', '\n', 'kaputt', `${generateEmergencyKey()}x\n`]) {
      fs.writeFileSync(file, content);
      expect(() => store.emergencyKey()).toThrow(/emergency-key.*besch\u00e4digt/);
      expect(() => store.emergencyKeyFile()).toThrow(/emergency-key.*besch\u00e4digt/);
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
  });

  it('takes a key file put back by hand with white space around the key, and leaves it as it is', () => {
    const key = generateEmergencyKey();
    store.emergencyKey();
    store.setBackupPassword('mein-backup-passwort');
    const file = path.join(dir, 'secrets', 'emergency-key');
    for (const content of [`${key}\n`, `${key}\r\n`, ` \t${key} \n\n`]) {
      fs.writeFileSync(file, content);
      expect(store.emergencyKey()).toBe(key);
      expect(store.emergencyKeyFile()).toBe(file);
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
  });

  it('makes no new emergency key once there is a backup password', () => {
    const key = store.emergencyKey();
    store.setBackupPassword('mein-backup-passwort');
    const file = path.join(dir, 'secrets', 'emergency-key');
    fs.rmSync(file);
    for (const call of [() => store.emergencyKey(), () => store.emergencyKeyFile(), () => new SecretStore(dir).emergencyKey()]) {
      let error: unknown = null;
      try {
        call();
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(EmergencyKeyMissingError);
      expect(error).toMatchObject({ name: 'EmergencyKeyMissingError' });
      const { message } = error as Error;
      expect(message).toContain(file);
      expect(message).not.toContain(key);
      expect(message).not.toContain('mein-backup-passwort');
      expect(fs.existsSync(file)).toBe(false);
    }
    expect(fs.readdirSync(path.join(dir, 'secrets'))).toEqual(['backup-password']);
  });

  it('makes the key on first use, through either call, while there is no backup password', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-other-'));
    try {
      expect(store.emergencyKey()).toMatch(KEY_FORMAT);
      const file = new SecretStore(other).emergencyKeyFile();
      expect(fs.readFileSync(file, 'utf8')).toMatch(KEY_FORMAT);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('keeps its own error for a damaged key file once there is a backup password', () => {
    store.emergencyKey();
    store.setBackupPassword('mein-backup-passwort');
    const file = path.join(dir, 'secrets', 'emergency-key');
    fs.writeFileSync(file, 'kaputt');
    expect(() => store.emergencyKey()).toThrow(/emergency-key.*besch\u00e4digt/);
    expect(() => store.emergencyKeyFile()).toThrow(/emergency-key.*besch\u00e4digt/);
    expect(fs.readFileSync(file, 'utf8')).toBe('kaputt');
  });

  it('restore writes both only while both files are missing', () => {
    const key = generateEmergencyKey();
    // Typed as a person would type it: the stored key is the clean one.
    store.restore('test-passwort-123', key.toLowerCase().replaceAll('-', ' '));
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('test-passwort-123');
    expect(store.emergencyKey()).toBe(key);
    // A second restore changes nothing.
    expect(() => store.restore('test-passwort-456', generateEmergencyKey())).toThrow(BackupPasswordExistsError);
    expect(fs.readFileSync(store.backupPasswordFile(), 'utf8')).toBe('test-passwort-123');
    expect(store.emergencyKey()).toBe(key);

    // A key file alone is enough to refuse: nothing is written.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-restore-'));
    try {
      const second = new SecretStore(other);
      const made = second.emergencyKey();
      expect(() => second.restore('test-passwort-123', key)).toThrow(Error);
      expect(second.hasBackupPassword()).toBe(false);
      expect(second.emergencyKey()).toBe(made);
      // Neither a password nor a key of the wrong form is taken, and nothing is written for it; no message names it.
      const third = new SecretStore(path.join(other, 'third'));
      expect(() => third.restore('kurz', key)).toThrow(InvalidBackupPasswordError);
      let message = '';
      try {
        third.restore('test-passwort-123', 'test-schluessel-abc');
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('test-schluessel-abc');
      expect(message).not.toContain('test-passwort-123');
      expect(fs.existsSync(path.join(other, 'third'))).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  // Etappe 8 (Design 4.2 Schritte 3 und 6, QD13): the key put back from the printout.
  describe('the key put back from the printout (Etappe 8)', () => {
    /** 10 December 2026, 21:05:09 local time: the name of the set-aside file in local time. */
    const NOW = new Date(2026, 11, 10, 21, 5, 9);
    const keyFile = () => path.join(dir, 'secrets', 'emergency-key');

    /** A store as after the setup: password and key, then the key file gone. */
    function withoutKey(): string {
      const key = store.emergencyKey();
      store.setBackupPassword('test-passwort-123');
      fs.rmSync(keyFile());
      return key;
    }

    it('emergencyKeyState is ok, missing or damaged and never throws', () => {
      // No folder at all: missing.
      expect(store.emergencyKeyState()).toBe('missing');
      const key = withoutKey();
      expect(store.emergencyKeyState()).toBe('missing');
      for (const content of [key, `${key}\n`, ` \t${key} \r\n`]) {
        fs.writeFileSync(keyFile(), content);
        expect(store.emergencyKeyState()).toBe('ok');
      }
      for (const content of ['', '\n', 'kaputt', `${key}x`, key.toLowerCase(), key.replaceAll('-', '')]) {
        fs.writeFileSync(keyFile(), content);
        expect(store.emergencyKeyState()).toBe('damaged');
      }
      // Something that cannot be read as a file at all is damaged too, never an error.
      fs.rmSync(keyFile());
      fs.mkdirSync(keyFile());
      expect(store.emergencyKeyState()).toBe('damaged');
    });

    it('putBackEmergencyKey writes the key only while the file is missing', () => {
      withoutKey();
      const typed = generateEmergencyKey();
      store.putBackEmergencyKey(typed, NOW);
      expect(fs.readFileSync(keyFile(), 'utf8')).toBe(typed);
      expect(store.emergencyKeyState()).toBe('ok');
      expect(store.emergencyKey()).toBe(typed);
      // The folder holds the two secrets and nothing else: no neighbour, no copy.
      expect(fs.readdirSync(path.join(dir, 'secrets')).sort()).toEqual(['backup-password', 'emergency-key']);
      // Only a key in its clean form is written, and the message names none.
      fs.rmSync(keyFile());
      for (const bad of ['test-schluessel-abc', typed.toLowerCase(), `${typed}-0000`]) {
        let message = '';
        try {
          store.putBackEmergencyKey(bad, NOW);
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).not.toBe('');
        expect(message).not.toContain(bad);
        expect(message).not.toContain(typed);
        expect(fs.existsSync(keyFile())).toBe(false);
      }
    });

    it.skipIf(process.platform === 'win32')('the new file has mode 0600', () => {
      withoutKey();
      store.putBackEmergencyKey(generateEmergencyKey(), NOW);
      expect(fs.statSync(keyFile()).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    });

    it('a damaged file is set aside as emergency-key.damaged-<local time> before the new one is written', () => {
      withoutKey();
      fs.writeFileSync(keyFile(), 'kaputt');
      const typed = generateEmergencyKey();
      store.putBackEmergencyKey(typed, NOW);
      const aside = path.join(dir, 'secrets', 'emergency-key.damaged-20261210-210509');
      expect(fs.readFileSync(aside, 'utf8')).toBe('kaputt');
      expect(fs.readFileSync(keyFile(), 'utf8')).toBe(typed);

      // A second damaged file in the same second keeps the first one: never overwritten, never deleted.
      fs.writeFileSync(keyFile(), 'wieder kaputt');
      store.putBackEmergencyKey(typed, NOW);
      expect(fs.readFileSync(aside, 'utf8')).toBe('kaputt');
      expect(fs.readFileSync(`${aside}-2`, 'utf8')).toBe('wieder kaputt');
      expect(fs.readFileSync(keyFile(), 'utf8')).toBe(typed);
      expect(fs.readdirSync(path.join(dir, 'secrets')).sort()).toEqual([
        'backup-password', 'emergency-key', 'emergency-key.damaged-20261210-210509', 'emergency-key.damaged-20261210-210509-2',
      ]);
    });

    it('a stop between setting aside and writing leaves the key missing, and the next start takes it back', () => {
      // What a stop between the two steps leaves on disk: the damaged file under its new name, no emergency-key.
      withoutKey();
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'secrets', 'emergency-key.damaged-20261210-210509'), 'kaputt');
      const next = new SecretStore(dir);
      expect(next.emergencyKeyState()).toBe('missing');
      // „Notfallschlüssel anzeigen" says it is missing, as for a file that is gone: the owner puts it back again.
      expect(() => next.emergencyKey()).toThrow(EmergencyKeyMissingError);
      const typed = generateEmergencyKey();
      next.putBackEmergencyKey(typed, new Date(2026, 11, 10, 21, 6, 0));
      expect(next.emergencyKey()).toBe(typed);
      expect(fs.readFileSync(path.join(dir, 'secrets', 'emergency-key.damaged-20261210-210509'), 'utf8')).toBe('kaputt');
    });

    it('with the file in order putBackEmergencyKey throws and changes nothing', () => {
      const key = store.emergencyKey();
      store.setBackupPassword('test-passwort-123');
      for (const content of [key, `${key}\n`]) {
        fs.writeFileSync(keyFile(), content);
        const before = fs.readdirSync(path.join(dir, 'secrets')).sort();
        let error: unknown = null;
        try {
          store.putBackEmergencyKey(generateEmergencyKey(), NOW);
        } catch (err) {
          error = err;
        }
        expect(error).toBeInstanceOf(EmergencyKeyPresentError);
        expect((error as Error).message).not.toContain(key);
        expect(fs.readFileSync(keyFile(), 'utf8')).toBe(content);
        expect(fs.readdirSync(path.join(dir, 'secrets')).sort()).toEqual(before);
      }
    });
  });

  it('encodes fixed bytes the same way every time', () => {
    expect(generateEmergencyKey(() => Buffer.alloc(32, 0))).toBe(Array(13).fill('0000').join('-'));
    expect(generateEmergencyKey(() => Buffer.alloc(32, 0xff))).toMatch(/^ZZZZ-ZZZZ-/);
    expect(generateEmergencyKey(() => Buffer.alloc(32, 0xff))).toMatch(KEY_FORMAT);
  });

  it('insists on exactly 32 random bytes', () => {
    expect(() => generateEmergencyKey(() => Buffer.alloc(31))).toThrow();
    expect(() => generateEmergencyKey(() => Buffer.alloc(33))).toThrow();
  });

  it('accepts a key as a person would type it', () => {
    const key = generateEmergencyKey();
    expect(normalizeEmergencyKey(key.toLowerCase().replaceAll('-', ' '))).toBe(key);
    expect(normalizeEmergencyKey(` ${key.replaceAll('-', '\t- ')} `)).toBe(key);
    expect(normalizeEmergencyKey('zu kurz')).toBeNull();
    expect(normalizeEmergencyKey(key + 'U')).toBeNull();
    expect(normalizeEmergencyKey(key + '0')).toBeNull();
    expect(normalizeEmergencyKey(42 as unknown as string)).toBeNull();
  });

  it('reads O as 0 and I and L as 1', () => {
    const typed = 'OoIi-LlOo-' + 'ABCD-'.repeat(2) + '0000-'.repeat(2) + '1111-'.repeat(3) + 'ZZZZ-3333-4444-' + '2222';
    const result = normalizeEmergencyKey(typed);
    expect(result).toMatch(KEY_FORMAT);
    expect(result!.startsWith('0011-1100-ABCD-')).toBe(true);
  });

  it('cleans any number of characters in groups of four', () => {
    expect(normalizeGroups('abcd-efgh', 8)).toBe('ABCD-EFGH');
    expect(normalizeGroups('abcd efgh', 8)).toBe('ABCD-EFGH');
    expect(normalizeGroups('abcd-efg', 8)).toBeNull();
    expect(normalizeGroups('abcd-efgu', 8)).toBeNull();
    expect(normalizeGroups(42, 8)).toBeNull();
    const key = generateEmergencyKey();
    for (const typed of [key.toLowerCase().replaceAll('-', ' '), key + 'U', 'zu kurz', 'OoIi-LlOo-' + 'ABCD-'.repeat(11)]) {
      expect(normalizeGroups(typed, 52)).toBe(normalizeEmergencyKey(typed));
    }
  });

  it.runIf(process.platform !== 'win32')('keeps the files private', () => {
    // The key first, as the setup does: once the password is stored, no key is made.
    store.emergencyKey();
    store.setBackupPassword('mein-backup-passwort');
    expect(fs.statSync(path.join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.backupPasswordFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(store.emergencyKeyFile()).mode & 0o777).toBe(0o600);
  });

  it('opens a real target with either secret', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-restic-'));
    try {
      const client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
      const target = path.join(tmp, 'target');
      // The key first, as the setup does: once the password is stored, no key is made.
      store.emergencyKey();
      store.setBackupPassword('mein-backup-passwort');
      const repo = { location: target, passwordFile: store.backupPasswordFile() };
      await client.init(repo);
      await client.addKey(repo, store.emergencyKeyFile());
      await expect(client.repositoryId({ ...repo, passwordFile: store.emergencyKeyFile() })).resolves.toMatch(
        /^[0-9a-f]{64}$/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(['  probe-passwort-xyz  ', 'probe-passwort-xyz\u0085'])(
    'restic trims %j around a password file (why the password may not have it)',
    async (padded) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-probe-'));
      try {
        const client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
        const paddedFile = path.join(tmp, 'padded');
        const bareFile = path.join(tmp, 'bare');
        fs.writeFileSync(paddedFile, padded);
        fs.writeFileSync(bareFile, 'probe-passwort-xyz');
        const location = path.join(tmp, 'target');
        await client.init({ location, passwordFile: paddedFile });
        await expect(client.repositoryId({ location, passwordFile: bareFile })).resolves.toMatch(/^[0-9a-f]{64}$/);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
