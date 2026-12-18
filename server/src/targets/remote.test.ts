import { createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, generateKeyPair, parseRemoteInput, rcloneOptions, withKey } from './remote.ts';

const base = { kind: 'storagebox', name: 'Storage Box', user: 'u123456-sub1', password: 'pw', auth: 'key', uploadLimitMbit: 10 };

describe('parseRemoteInput', () => {
  it('cleans and refuses addresses and folders as people paste them', () => {
    const base = { kind: 'storagebox', name: 'Storage Box', user: 'u123456-sub1', password: 'pw', auth: 'key', uploadLimitMbit: 10 };
    expect(parseRemoteInput({ ...base, host: ' sftp://U123456-sub1.your-storagebox.de/ ', path: '/unraid-backup/' }))
      .toMatchObject({ host: 'u123456-sub1.your-storagebox.de', port: 23, path: 'unraid-backup' });
    for (const host of ['u123456.your-storagebox.de:23', 'a b', '']) {
      expect(() => parseRemoteInput({ ...base, host, path: 'x' })).toThrow(expect.objectContaining({ code: 'invalid_input', field: 'host' }));
    }
    for (const path of ['a/../b', 'a//b', 'a\\b']) {
      expect(() => parseRemoteInput({ ...base, host: 'h.de', path })).toThrow(expect.objectContaining({ field: 'path' }));
    }
  });

  it('gives the whole input, with the defaults for port and folder', () => {
    expect(parseRemoteInput({ ...base, kind: 'sftp', name: '  Server  ', host: 'ssh://192.168.0.10', password: 'p w' })).toEqual({
      kind: 'sftp', name: 'Server', host: '192.168.0.10', port: 22, user: 'u123456-sub1', path: 'unraid-backup',
      auth: 'key', password: 'p w', uploadLimitMbit: 10,
    });
    expect(DEFAULT_PORT).toEqual({ storagebox: 23, sftp: 22 });
    expect(parseRemoteInput({ ...base, host: 'h.de', port: 2222, path: 'a/b c/d', auth: 'password', uploadLimitMbit: null }))
      .toMatchObject({ port: 2222, path: 'a/b c/d', auth: 'password', uploadLimitMbit: null });
    expect(parseRemoteInput({ ...base, host: 'h.de', uploadLimitMbit: undefined })).toMatchObject({ uploadLimitMbit: null });
    // A cleaned input passes again unchanged.
    const once = parseRemoteInput({ ...base, host: ' SFTP://H.de// ', path: '/x/' });
    expect(parseRemoteInput(once)).toEqual(once);
  });

  it('refuses each field that does not fit, and names it', () => {
    const ok = { ...base, host: 'h.de', path: 'x' };
    const cases: [Record<string, unknown>, string][] = [
      [{ name: '' }, 'name'], [{ name: 'x'.repeat(41) }, 'name'], [{ name: 7 }, 'name'],
      [{ host: '-h.de' }, 'host'], [{ host: 'h_d.de' }, 'host'], [{ host: 'h.de/x' }, 'host'], [{ host: 3 }, 'host'],
      [{ port: 0 }, 'port'], [{ port: 65_536 }, 'port'], [{ port: '22' }, 'port'], [{ port: 2.5 }, 'port'],
      [{ user: '' }, 'user'], [{ user: '-u' }, 'user'], [{ user: 'a b' }, 'user'], [{ user: `u${'x'.repeat(64)}` }, 'user'],
      [{ path: '.' }, 'path'], [{ path: 'a/./b' }, 'path'], [{ path: 'a\u0007b' }, 'path'], [{ path: 'x'.repeat(1025) }, 'path'],
      [{ path: '/' }, 'path'], [{ path: 5 }, 'path'],
      [{ password: '' }, 'password'], [{ password: 'a\nb' }, 'password'], [{ password: 'a\rb' }, 'password'],
      [{ password: 'x'.repeat(1025) }, 'password'], [{ password: undefined }, 'password'],
    ];
    for (const [change, field] of cases) {
      expect(() => parseRemoteInput({ ...ok, ...change }), JSON.stringify(change)).toThrow(
        expect.objectContaining({ name: 'TargetError', code: 'invalid_input', field }),
      );
    }
    expect(parseRemoteInput({ ...ok, path: 'x'.repeat(1024), password: 'x'.repeat(1024), user: `u${'x'.repeat(63)}` })).toMatchObject({ path: 'x'.repeat(1024) });
    expect(() => parseRemoteInput({ ...ok, auth: 'beides' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });

  it("takes 0, 10001, 1.5 and '10' as no limit value", () => {
    for (const uploadLimitMbit of [0, 10_001, 1.5, '10']) {
      expect(() => parseRemoteInput({ ...base, host: 'h.de', uploadLimitMbit })).toThrow(
        expect.objectContaining({ code: 'invalid_input', field: 'uploadLimitMbit' }),
      );
    }
    expect(parseRemoteInput({ ...base, host: 'h.de', uploadLimitMbit: 10_000 })).toMatchObject({ uploadLimitMbit: 10_000 });
    expect(parseRemoteInput({ ...base, host: 'h.de', uploadLimitMbit: 1 })).toMatchObject({ uploadLimitMbit: 1 });
  });

  it('refuses the kinds that later parts bring', () => {
    for (const kind of ['onedrive', 'gdrive', 's3', 'nas', 'local', undefined]) {
      expect(() => parseRemoteInput({ ...base, kind, host: 'h.de' })).toThrow(expect.objectContaining({ code: 'invalid_input', field: 'kind' }));
    }
    expect(() => parseRemoteInput(null)).toThrow(expect.objectContaining({ code: 'invalid_input', field: 'kind' }));
  });
});

describe('the key of the app', () => {
  it('generates an ed25519 key whose public line ssh can read', () => {
    const { privatePem, publicLine } = generateKeyPair();
    expect(publicLine.startsWith('ssh-ed25519 ')).toBe(true);
    expect(publicLine.endsWith(' unraid-backup')).toBe(true);
    const blob = Buffer.from(publicLine.split(' ')[1]!, 'base64');
    // The wire format: string "ssh-ed25519", then string of the 32 bytes of the key.
    expect(blob.readUInt32BE(0)).toBe(11);
    expect(blob.subarray(4, 15).toString('ascii')).toBe('ssh-ed25519');
    expect(blob.readUInt32BE(15)).toBe(32);
    expect(blob.length).toBe(4 + 11 + 4 + 32);
    expect(privatePem).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
    const key = createPrivateKey(privatePem);
    expect(key.asymmetricKeyType).toBe('ed25519');
    // The public line belongs to the private key.
    const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
    expect(blob.subarray(19).equals(raw)).toBe(true);
    expect(generateKeyPair().publicLine).not.toBe(publicLine);
  });

  it('adds the line to authorized_keys and keeps every other key', () => {
    const k = 'ssh-ed25519 AAAAC3 unraid-backup';
    expect(withKey(null, k)).toBe(`${k}\n`);
    expect(withKey('', k)).toBe(`${k}\n`);
    expect(withKey('a\n', k)).toBe(`a\n${k}\n`);
    expect(withKey('a', k)).toBe(`a\n${k}\n`);
    expect(withKey(`a\n${k}\n`, k)).toBe(`a\n${k}\n`);
    expect(withKey(`${k}\r\nb\r\n`, k)).toBe(`${k}\r\nb\r\n`);
  });
});

describe('rcloneOptions', () => {
  it('gives restic the program, its arguments and four connections', () => {
    expect(rcloneOptions('/usr/local/bin/rclone')).toEqual([
      'rclone.program=/usr/local/bin/rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4',
    ]);
  });

  it('refuses a program path with a space, without naming the path', () => {
    const err = (() => {
      try {
        rcloneOptions('C:/Program Files/rclone/rclone.exe');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(TypeError);
    expect((err as TypeError).message).toContain('rclone.program');
    expect((err as TypeError).message).not.toContain('Program Files');
  });
});
