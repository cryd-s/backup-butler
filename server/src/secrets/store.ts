import { randomBytes as cryptoRandomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../store/private-files.ts';

export const BACKUP_PASSWORD_MIN = 10;
export const BACKUP_PASSWORD_MAX = 256;

/** Crockford's Base32: no I, L, O and U, so nothing reads as another character. */
export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_BYTES = 32;
const KEY_CHARS = 52;
const KEY_FORMAT = /^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/;

// Error messages never contain a password or a key, nor a part of one.
export class BackupPasswordExistsError extends Error {
  constructor() {
    super('Es gibt schon ein Backup-Passwort. Es wird nie überschrieben.');
    this.name = 'BackupPasswordExistsError';
  }
}

export class InvalidBackupPasswordError extends Error {
  constructor() {
    super(
      `Das Backup-Passwort ist ungültig: ${BACKUP_PASSWORD_MIN} bis ${BACKUP_PASSWORD_MAX} Zeichen, ` +
        'ohne Zeilenumbruch und ohne Leerzeichen am Anfang oder Ende.',
    );
    this.name = 'InvalidBackupPasswordError';
  }
}

/**
 * The key file is gone while a backup password is stored. A new key would
 * open none of the targets made so far and would not match the owner's
 * printout, so none is made. The message names the file, never a key.
 */
export class EmergencyKeyMissingError extends Error {
  readonly file: string;

  constructor(file: string) {
    super(
      `Die Datei ${file} mit dem Notfallschlüssel fehlt. Es wird kein neuer Schlüssel erzeugt, ` +
        'weil er die vorhandenen Ziele nicht öffnen würde.',
    );
    this.name = 'EmergencyKeyMissingError';
    this.file = file;
  }
}

/**
 * Etappe 8 (Design 4.2 Schritt 6): the key file is there and holds a key, so none is put back. Names no key.
 */
export class EmergencyKeyPresentError extends Error {
  constructor() {
    super('Die Datei mit dem Notfallschlüssel ist da und in Ordnung. Sie wird nicht überschrieben.');
    this.name = 'EmergencyKeyPresentError';
  }
}

/** JJJJMMTT-HHMMSS in the local time of `now`. */
function localStamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-`
    + `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** 32 random bytes as 52 Crockford-Base32 characters in 13 groups of 4. */
export function generateEmergencyKey(randomBytes: (n: number) => Buffer = cryptoRandomBytes): string {
  const bytes = randomBytes(KEY_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length !== KEY_BYTES) {
    throw new Error(`Für den Notfallschlüssel werden genau ${KEY_BYTES} Zufallsbyte gebraucht.`);
  }
  // 256 bits, padded with 4 zero bits at the end to 260 = 52 * 5.
  let value = BigInt(`0x${bytes.toString('hex')}`) << 4n;
  let chars = '';
  for (let i = 0; i < KEY_CHARS; i++) {
    chars = ALPHABET[Number(value & 31n)]! + chars;
    value >>= 5n;
  }
  return chars.match(/.{4}/g)!.join('-');
}

/**
 * What a person typed, as `chars` characters of ALPHABET in groups of four:
 * white space and hyphens dropped, upper case, O read as 0, I and L as 1.
 * Null when it cannot be such a text.
 */
export function normalizeGroups(input: unknown, chars: number): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== chars) return null;
  for (const c of cleaned) if (!ALPHABET.includes(c)) return null;
  return cleaned.match(/.{4}/g)!.join('-');
}

/** What a person typed, as the key in its canonical form, or null if it cannot be a key. */
export function normalizeEmergencyKey(input: string): string | null {
  return normalizeGroups(input, KEY_CHARS);
}

/**
 * The backup password as it would be stored, or InvalidBackupPasswordError.
 * Lets a caller refuse a password before it makes anything else.
 */
export function validateBackupPassword(password: unknown): string {
  if (typeof password !== 'string') throw new InvalidBackupPasswordError();
  const normalized = password.normalize('NFC');
  if (normalized.length < BACKUP_PASSWORD_MIN || normalized.length > BACKUP_PASSWORD_MAX) {
    throw new InvalidBackupPasswordError();
  }
  // A lone surrogate would be stored as U+FFFD, which is a different password.
  if (!normalized.isWellFormed()) throw new InvalidBackupPasswordError();
  if (/\p{Cc}/u.test(normalized)) throw new InvalidBackupPasswordError();
  // restic trims Unicode white space (U+0085 included) around a password file and strips a leading BOM.
  // What is stored must be what the owner types into restic by hand.
  if (/^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(normalized)) throw new InvalidBackupPasswordError();
  return normalized;
}

/**
 * The two secrets that open every backup. Never overwrites, never regenerates.
 * The emergency key is made only while there is no backup password yet: the
 * setup makes it first, so every target gets the key the owner was shown.
 */
export class SecretStore {
  private readonly dir: string;
  private readonly passwordPath: string;
  private readonly keyPath: string;

  constructor(configDir: string) {
    this.dir = path.join(configDir, 'secrets');
    this.passwordPath = path.join(this.dir, 'backup-password');
    this.keyPath = path.join(this.dir, 'emergency-key');
  }

  hasBackupPassword(): boolean {
    const content = readPrivateFile(this.passwordPath);
    return content !== null && content.length > 0;
  }

  setBackupPassword(password: string): void {
    const valid = validateBackupPassword(password);
    if (readPrivateFile(this.passwordPath) !== null) throw new BackupPasswordExistsError();
    // The key first, so every caller gets it before the password exists.
    this.emergencyKey();
    ensurePrivateDir(this.dir);
    writePrivateFile(this.passwordPath, valid);
  }

  backupPasswordFile(): string {
    return this.passwordPath;
  }

  emergencyKey(): string {
    // A file put back by hand often ends with a line break; restic trims it too.
    const existing = readPrivateFile(this.keyPath)?.trim() ?? null;
    if (existing !== null) {
      if (!KEY_FORMAT.test(existing)) {
        throw new Error(
          `Die Datei ${this.keyPath} mit dem Notfallschlüssel ist beschädigt. Sie wird nicht ersetzt.`,
        );
      }
      return existing;
    }
    if (this.hasBackupPassword()) throw new EmergencyKeyMissingError(this.keyPath);
    const key = generateEmergencyKey();
    ensurePrivateDir(this.dir);
    writePrivateFile(this.keyPath, key);
    return key;
  }

  emergencyKeyFile(): string {
    this.emergencyKey();
    return this.keyPath;
  }

  /**
   * Etappe 8 (Design 4.2 Schritt 3). Never throws: 'missing' while there is no file, 'damaged' when there is one but it
   * holds no key (or cannot be read as a file at all), 'ok' otherwise. Makes nothing.
   */
  emergencyKeyState(): 'ok' | 'missing' | 'damaged' {
    let content: string | null;
    try {
      content = readPrivateFile(this.keyPath);
    } catch {
      return 'damaged';
    }
    if (content === null) return 'missing';
    return KEY_FORMAT.test(content.trim()) ? 'ok' : 'damaged';
  }

  /**
   * Etappe 8 (Design 4.2 Schritt 6, QD13): writes `key` (in its clean form, normalizeEmergencyKey) as emergency-key, with
   * 0600 and atomically, only while the file is missing or damaged. A damaged file is first renamed to
   * emergency-key.damaged-<JJJJMMTT-HHMMSS> (local time of `now`; -2, -3 … when that name is taken), never deleted. With
   * the file in order: EmergencyKeyPresentError, nothing changed. The caller proves the key before. No message names it.
   */
  putBackEmergencyKey(key: string, now: Date): void {
    if (typeof key !== 'string' || !KEY_FORMAT.test(key)) {
      throw new Error('Der Notfallschlüssel hat nicht die Form eines Notfallschlüssels.');
    }
    const state = this.emergencyKeyState();
    if (state === 'ok') throw new EmergencyKeyPresentError();
    ensurePrivateDir(this.dir);
    if (state === 'damaged') {
      const base = `${this.keyPath}.damaged-${localStamp(now)}`;
      let aside = base;
      for (let n = 2; fs.existsSync(aside); n++) aside = `${base}-${n}`;
      fs.renameSync(this.keyPath, aside);
    }
    writePrivateFile(this.keyPath, key);
  }

  /**
   * Etappe 7, Design 3.4 Schritt 4: both secrets of an existing backup, taken over by „Vorhandenes Backup verbinden".
   * Writes only while both files are missing (BackupPasswordExistsError while there is a password, an Error while there
   * is a key file); never overwrites, never makes a key. The key first, then the password; should the password fail,
   * the key written here goes again. The messages name no secret.
   */
  restore(password: string, emergencyKey: string): void {
    const valid = validateBackupPassword(password);
    const key = normalizeEmergencyKey(emergencyKey);
    if (key === null) throw new Error('Der Notfallschlüssel hat nicht die Form eines Notfallschlüssels.');
    if (readPrivateFile(this.passwordPath) !== null) throw new BackupPasswordExistsError();
    if (readPrivateFile(this.keyPath) !== null) {
      throw new Error(`Die Datei ${this.keyPath} mit dem Notfallschlüssel gibt es schon. Sie wird nicht überschrieben.`);
    }
    ensurePrivateDir(this.dir);
    writePrivateFile(this.keyPath, key);
    try {
      writePrivateFile(this.passwordPath, valid);
    } catch (err) {
      fs.rmSync(this.keyPath, { force: true });
      throw err;
    }
  }
}
