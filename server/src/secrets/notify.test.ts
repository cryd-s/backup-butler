import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotifySecrets } from './notify.ts';

let configDir: string;
let secrets: NotifySecrets;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-notify-secrets-'));
  secrets = new NotifySecrets(configDir);
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

const mode = (p: string): number => fs.statSync(p).mode & 0o777;
const folder = (): string => path.join(configDir, 'secrets', 'notify');

describe('NotifySecrets', () => {
  it('keeps the bot token of Telegram as the third name, in a file of its own', () => {
    expect(secrets.get('telegram-token')).toBeNull();
    secrets.set('telegram-token', '000000:TEST-kein-echter-Schluessel');
    secrets.set('ha-token', 'test-schluessel-abc');
    expect(secrets.get('telegram-token')).toBe('000000:TEST-kein-echter-Schluessel');
    expect(fs.readdirSync(folder()).sort()).toEqual(['ha-token', 'telegram-token']);
    secrets.remove('telegram-token');
    expect(secrets.get('telegram-token')).toBeNull();
    expect(secrets.get('ha-token')).toBe('test-schluessel-abc');
  });

  it('set, get and remove the two names', () => {
    expect(secrets.get('email-password')).toBeNull();
    expect(secrets.get('ha-token')).toBeNull();
    secrets.set('email-password', 'test-passwort-123');
    secrets.set('ha-token', 'test-schluessel-abc');
    expect(secrets.get('email-password')).toBe('test-passwort-123');
    expect(secrets.get('ha-token')).toBe('test-schluessel-abc');
    expect(fs.readFileSync(path.join(folder(), 'email-password'), 'utf8')).toBe('test-passwort-123');
    secrets.set('email-password', 'test-passwort-456');
    expect(secrets.get('email-password')).toBe('test-passwort-456');
    secrets.remove('email-password');
    expect(secrets.get('email-password')).toBeNull();
    expect(secrets.get('ha-token')).toBe('test-schluessel-abc');
    // A missing file is no error.
    secrets.remove('email-password');
    expect(fs.readdirSync(folder()).sort()).toEqual(['ha-token']);
  });

  it('refuses any other name', () => {
    for (const name of ['../backup-password', 'password', '', 'email-password/..', 'ha-token.bak', 'telegram', 'telegram-token/..']) {
      expect(() => secrets.get(name as never)).toThrow(TypeError);
      expect(() => secrets.set(name as never, 'x')).toThrow(TypeError);
      expect(() => secrets.remove(name as never)).toThrow(TypeError);
    }
    try {
      secrets.set('nope' as never, 'test-passwort-123');
    } catch (err) {
      expect(String((err as Error).message)).not.toContain('test-passwort-123');
    }
    expect(fs.readdirSync(configDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('writes the folder 0700 and the file 0600', () => {
    secrets.set('ha-token', 'test-schluessel-abc');
    expect(mode(path.join(configDir, 'secrets'))).toBe(0o700);
    expect(mode(folder())).toBe(0o700);
    expect(mode(path.join(folder(), 'ha-token'))).toBe(0o600);
  });
});
