import { describe, expect, it } from 'vitest';
import { DEFAULT_ONEDRIVE_PATH, parseOneDriveInput, parseOneDrivePath } from './onedrive.ts';
import { TargetError } from './service.ts';

/** The error `call` throws; fails the test if it throws none. */
function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (err) {
    return err;
  }
  throw new Error('nothing was thrown');
}

describe('parseOneDrivePath', () => {
  it('parses the folder in OneDrive', () => {
    expect(DEFAULT_ONEDRIVE_PATH).toBe('Unraid-Backup');
    expect(parseOneDrivePath('')).toBe('Unraid-Backup');
    expect(parseOneDrivePath(undefined)).toBe('Unraid-Backup');
    expect(parseOneDrivePath('/Backups/Server/')).toBe('Backups/Server');
    expect(parseOneDrivePath('Meine Bilder (2024)')).toBe('Meine Bilder (2024)');
    expect(parseOneDrivePath('\u00c4-\u00f6_\u00fc.1')).toBe('\u00c4-\u00f6_\u00fc.1');
    // Three parts, each 100 characters, would be too long together; three that make 200 with the / are not.
    expect(parseOneDrivePath(`${'a'.repeat(100)}/${'b'.repeat(99)}`)).toBe(`${'a'.repeat(100)}/${'b'.repeat(99)}`);
    expect(parseOneDrivePath('a/b/c')).toBe('a/b/c');
    // A cleaned folder passes again unchanged.
    expect(parseOneDrivePath(parseOneDrivePath('/Backups/Server/'))).toBe('Backups/Server');

    const refused = [
      'a/b/c/d', 'a//b', '.versteckt', 'ende.', 'ende ', 'x#y', 'a\\b', 'a:b',
      'a'.repeat(101), ['x'.repeat(70), 'y'.repeat(70), 'z'.repeat(70)].join('/'),
      '/', ' a', 'a/ b', 'a/.b', 'a/b./c', '-a', 'a\u0000b', 'a\nb', 'a*b', 'a?b', 'a"b', 'a|b', 'a<b', 'a%b',
      `${'a'.repeat(100)}/${'b'.repeat(100)}`, 7, null, {},
    ];
    for (const raw of refused) {
      const err = thrown(() => parseOneDrivePath(raw));
      expect(err, String(raw)).toBeInstanceOf(TargetError);
      expect(err).toMatchObject({ code: 'invalid_input', field: 'path' });
      // The error never carries the value.
      if (typeof raw === 'string' && raw !== '') expect((err as Error).message).not.toContain(raw);
    }
  });
});

describe('parseOneDriveInput', () => {
  const SIGN_IN = '0f3c9a52-7d1e-4b8a-9c2f-5e6d7a8b9c0d';
  const ok = { name: '  OneDrive  ', path: '/Unraid-Backup/', uploadLimitMbit: 20, signInId: SIGN_IN };

  it('gives the input of a new OneDrive target, cleaned', () => {
    expect(parseOneDriveInput(ok)).toEqual({ name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: 20, signInId: SIGN_IN });
    expect(parseOneDriveInput({ ...ok, path: undefined, uploadLimitMbit: null }))
      .toEqual({ name: 'OneDrive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId: SIGN_IN });
    expect(parseOneDriveInput({ ...ok, uploadLimitMbit: undefined })).toMatchObject({ uploadLimitMbit: null });
    // The kind is the route's to check; it does not come back.
    expect(parseOneDriveInput({ ...ok, kind: 'onedrive' })).not.toHaveProperty('kind');
    const once = parseOneDriveInput(ok);
    expect(parseOneDriveInput(once)).toEqual(once);
  });

  it('refuses each field that does not fit, in the order name, path, upload limit, sign-in', () => {
    const cases: [Record<string, unknown>, string | undefined][] = [
      [{ name: '' }, 'name'], [{ name: '   ' }, 'name'], [{ name: 'x'.repeat(41) }, 'name'], [{ name: 7 }, 'name'],
      [{ path: 'a/b/c/d' }, 'path'], [{ path: 5 }, 'path'],
      [{ uploadLimitMbit: 0 }, 'uploadLimitMbit'], [{ uploadLimitMbit: 10_001 }, 'uploadLimitMbit'],
      [{ uploadLimitMbit: 2.5 }, 'uploadLimitMbit'], [{ uploadLimitMbit: '20' }, 'uploadLimitMbit'],
      // A sign-in is no field the owner types: invalid_input without a field.
      [{ signInId: 'abc' }, undefined], [{ signInId: undefined }, undefined], [{ signInId: SIGN_IN.toUpperCase() }, undefined],
      // Several wrong at once: the first in the order counts.
      [{ name: '', path: 'a:b', uploadLimitMbit: 0, signInId: 'x' }, 'name'],
      [{ path: 'a:b', uploadLimitMbit: 0, signInId: 'x' }, 'path'],
      [{ uploadLimitMbit: 0, signInId: 'x' }, 'uploadLimitMbit'],
    ];
    for (const [over, field] of cases) {
      const err = thrown(() => parseOneDriveInput({ ...ok, ...over }));
      expect(err, JSON.stringify(over)).toBeInstanceOf(TargetError);
      expect((err as TargetError).code).toBe('invalid_input');
      expect((err as TargetError).field, JSON.stringify(over)).toBe(field);
    }
    expect(thrown(() => parseOneDriveInput('kein Objekt'))).toMatchObject({ code: 'invalid_input', field: 'name' });
    expect(thrown(() => parseOneDriveInput(null))).toMatchObject({ code: 'invalid_input', field: 'name' });
  });
});
