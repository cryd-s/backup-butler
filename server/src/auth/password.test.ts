import { randomBytes, scrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hashPassword,
  validateCredentialsInput,
  verifyPassword,
} from './password.ts';

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword('langes-passwort-1');
    expect(h.startsWith('scrypt$65536$8$1$')).toBe(true);
    expect(await verifyPassword('langes-passwort-1', h)).toBe(true);
    expect(await verifyPassword('langes-passwort-2', h)).toBe(false);
  });
  it('salts every hash', async () => {
    expect(await hashPassword('langes-passwort-1')).not.toBe(await hashPassword('langes-passwort-1'));
  });
  it('uses a 16 byte salt and a 32 byte hash', async () => {
    const parts = (await hashPassword('langes-passwort-1')).split('$');
    expect(parts).toHaveLength(6);
    expect(Buffer.from(parts[4]!, 'base64')).toHaveLength(16);
    expect(Buffer.from(parts[5]!, 'base64')).toHaveLength(32);
  });
  it('treats composed and decomposed umlauts as the same password', async () => {
    const h = await hashPassword('Passwörter-123'); // o with umlaut as one character
    expect(await verifyPassword('Passwörter-123', h)).toBe(true); // o + combining diaeresis
  });
  it('returns false for a stored value it cannot read', async () => {
    expect(await verifyPassword('langes-passwort-1', 'kaputt')).toBe(false);
    expect(await verifyPassword('langes-passwort-1', '')).toBe(false);
  });
  it('returns false instead of throwing for absurd parameters', async () => {
    const salt = Buffer.alloc(16, 1).toString('base64');
    const hash = Buffer.alloc(32, 2).toString('base64');
    for (const params of [
      '4294967296$8$1',
      '131072$8$1',
      '65536$1000000$1',
      '65536$8$1000',
      '3$8$1',
      '0$8$1',
      '65536$8$0',
      '-1$8$1',
      '65536$8$1.5',
    ]) {
      expect(await verifyPassword('x', `scrypt$${params}$${salt}$${hash}`)).toBe(false);
    }
    expect(await verifyPassword('x', `scrypt$65536$8$1$${salt}`)).toBe(false);
    expect(await verifyPassword('x', `scrypt$65536$8$1$${salt}$`)).toBe(false);
    expect(await verifyPassword('x', `bcrypt$65536$8$1$${salt}$${hash}`)).toBe(false);
  });
  it('reports a failing calculation without throwing', async () => {
    const names: string[] = [];
    const hash = await hashPassword('langes-passwort-1');
    expect(await verifyPassword(42 as unknown as string, hash, (n) => names.push(n))).toBe(false);
    expect(names).toEqual(['TypeError']);
  });
  it('does not report a wrong password or an unreadable stored value', async () => {
    const names: string[] = [];
    expect(await verifyPassword('falsch-falsch-1', await hashPassword('langes-passwort-1'), (n) => names.push(n))).toBe(false);
    expect(await verifyPassword('langes-passwort-1', 'kaputt', (n) => names.push(n))).toBe(false);
    expect(names).toEqual([]);
  });
  it('does not report a stored value whose parameters scrypt would refuse (N >= 2^(16 r))', async () => {
    const names: string[] = [];
    const salt = Buffer.alloc(16, 1).toString('base64');
    const hash = Buffer.alloc(32, 2).toString('base64');
    expect(await verifyPassword('x', `scrypt$65536$1$1$${salt}$${hash}`, (n) => names.push(n))).toBe(false);
    expect(names).toEqual([]);
  });
  it('reads N, r and p from the stored value', async () => {
    const salt = randomBytes(16);
    const derived = await new Promise<Buffer>((resolve, reject) =>
      scrypt('Passwörter-123', salt, 32, { N: 1024, r: 8, p: 2 }, (e, k) => (e ? reject(e) : resolve(k))),
    );
    const stored = `scrypt$1024$8$2$${salt.toString('base64')}$${derived.toString('base64')}`;
    expect(await verifyPassword('Passwörter-123', stored)).toBe(true);
    expect(await verifyPassword('Passwörter-124', stored)).toBe(false);
  });
});

describe('validateCredentialsInput', () => {
  it('trims the user name and keeps the password as typed', () => {
    expect(validateCredentialsInput('  chef  ', ' langes passwort ')).toEqual({
      ok: true,
      username: 'chef',
      password: ' langes passwort ',
    });
  });
  it('returns the NFC-normalized password', () => {
    expect(validateCredentialsInput('chef', 'Passwörter-123')).toEqual({
      ok: true,
      username: 'chef',
      password: 'Passwörter-123',
    });
  });
  it('counts the length after normalization', () => {
    // 5 x (o + diaeresis) = 10 code units raw, 5 after NFC
    expect(validateCredentialsInput('chef', 'ö'.repeat(5))).toEqual({ ok: false, field: 'password' });
    expect(validateCredentialsInput('chef', 'ö'.repeat(10)).ok).toBe(true);
  });
  it('accepts the exact limits', () => {
    expect(validateCredentialsInput('x'.repeat(64), 'x'.repeat(10)).ok).toBe(true);
    expect(validateCredentialsInput('chef', 'x'.repeat(256)).ok).toBe(true);
  });
  it.each([
    ['chef', '123456789', 'password'],
    ['chef', 'x'.repeat(257), 'password'],
    ['chef', 42, 'password'],
    ['chef', undefined, 'password'],
    ['', 'langes-passwort-1', 'username'],
    ['   ', 'langes-passwort-1', 'username'],
    ['x'.repeat(65), 'langes-passwort-1', 'username'],
    [null, 'langes-passwort-1', 'username'],
  ])('rejects %j / %j at %s', (u, p, field) => {
    expect(validateCredentialsInput(u, p)).toEqual({ ok: false, field });
  });
});
