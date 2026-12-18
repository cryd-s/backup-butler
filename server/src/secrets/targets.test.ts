import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TargetSecrets } from './targets.ts';

let configDir: string;
let secrets: TargetSecrets;

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-target-secrets-'));
  secrets = new TargetSecrets(configDir);
});

afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true });
});

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

describe('TargetSecrets', () => {
  it.skipIf(process.platform === 'win32')('makes the folder 0700 and the files 0600', () => {
    const id = randomUUID();
    secrets.write(id, 'rclone.conf', '[ziel]\n');
    secrets.write(id, 'known_hosts', 'h ssh-ed25519 AAAA\n');
    expect(secrets.dir(id)).toBe(path.join(configDir, 'secrets', 'targets', id));
    expect(mode(secrets.dir(id))).toBe(0o700);
    expect(mode(path.join(configDir, 'secrets', 'targets'))).toBe(0o700);
    expect(mode(path.join(configDir, 'secrets'))).toBe(0o700);
    expect(mode(secrets.file(id, 'rclone.conf'))).toBe(0o600);
    expect(mode(secrets.file(id, 'known_hosts'))).toBe(0o600);

    const tmp = secrets.tmpDir(randomUUID());
    expect(path.dirname(tmp)).toBe(path.join(configDir, 'secrets', 'tmp'));
    expect(mode(tmp)).toBe(0o700);
    expect(mode(path.dirname(tmp))).toBe(0o700);
  });

  it('writes, reads and removes the files of a target', () => {
    const id = randomUUID();
    expect(secrets.read(id, 'ssh-key.pub')).toBeNull();
    secrets.write(id, 'ssh-key.pub', 'ssh-ed25519 AAAA unraid-backup\n');
    expect(secrets.read(id, 'ssh-key.pub')).toBe('ssh-ed25519 AAAA unraid-backup\n');
    expect(secrets.file(id, 'ssh-key')).toBe(path.join(configDir, 'secrets', 'targets', id, 'ssh-key'));
    secrets.remove(id);
    expect(fs.existsSync(secrets.dir(id))).toBe(false);
    // Nothing there is no error.
    secrets.remove(id);
  });

  it('refuses an id that is no UUID', () => {
    for (const id of ['../x', '', 'abc', `${randomUUID()}/..`, randomUUID().toUpperCase()]) {
      expect(() => secrets.dir(id)).toThrow(TypeError);
      expect(() => secrets.write(id, 'rclone.conf', 'x')).toThrow(TypeError);
      expect(() => secrets.tmpDir(id)).toThrow(TypeError);
    }
    expect(() => secrets.file(randomUUID(), '../backup-password' as never)).toThrow(TypeError);
    expect(fs.readdirSync(configDir)).toEqual([]);
  });

  it('clearTmp removes what a hard stop left', () => {
    const left = secrets.tmpDir(randomUUID());
    fs.writeFileSync(path.join(left, 'rclone.conf'), '[quelle]\n[ziel]\n');
    const id = randomUUID();
    secrets.write(id, 'rclone.conf', '[ziel]\n');

    secrets.clearTmp();
    expect(fs.existsSync(path.join(configDir, 'secrets', 'tmp'))).toBe(false);
    // The files of the targets stay.
    expect(secrets.read(id, 'rclone.conf')).toBe('[ziel]\n');
    // Without anything under tmp it is no error either.
    secrets.clearTmp();
  });

  it('lists the folders of the targets, and none that is no UUID or no folder', () => {
    expect(secrets.ids()).toEqual([]);
    const [a, b] = [randomUUID(), randomUUID()];
    secrets.write(a, 'rclone.conf', '[ziel]\n');
    secrets.write(b, 'known_hosts', 'h ssh-ed25519 AAAA\n');
    fs.mkdirSync(path.join(configDir, 'secrets', 'targets', 'kein-ziel'));
    fs.writeFileSync(path.join(configDir, 'secrets', 'targets', randomUUID()), 'eine Datei');
    expect(secrets.ids().sort()).toEqual([a, b].sort());
    secrets.remove(a);
    expect(secrets.ids()).toEqual([b]);
  });
});
