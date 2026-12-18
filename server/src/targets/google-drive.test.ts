import { describe, expect, it } from 'vitest';
import { DEFAULT_GDRIVE_PATH, parseGoogleDriveInput, parseGoogleDrivePath } from './google-drive.ts';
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

describe('parseGoogleDrivePath', () => {
  it('parses the folder in Google Drive', () => {
    expect(DEFAULT_GDRIVE_PATH).toBe('Unraid-Backup');
    expect(parseGoogleDrivePath('')).toBe('Unraid-Backup');
    expect(parseGoogleDrivePath(undefined)).toBe('Unraid-Backup');
    expect(parseGoogleDrivePath('/Backups/')).toBe('Backups');
    expect(parseGoogleDrivePath('Meine Bilder (2024)')).toBe('Meine Bilder (2024)');
    expect(parseGoogleDrivePath('\u00c4-\u00f6_\u00fc.1')).toBe('\u00c4-\u00f6_\u00fc.1');
    expect(parseGoogleDrivePath('a'.repeat(100))).toBe('a'.repeat(100));
    // A cleaned folder passes again unchanged.
    expect(parseGoogleDrivePath(parseGoogleDrivePath('/Backups/'))).toBe('Backups');

    // One level in "Meine Ablage" only (Spec G9): a / inside is refused, also where OneDrive takes it.
    const refused = [
      'a/b', '/a/b/', 'Backups/Server', 'a/b/c', '.x', 'ende.', 'ende ', 'x#y', 'a'.repeat(101), '/', 'a:b', 'a\\b', 7, null, {},
    ];
    for (const raw of refused) {
      const err = thrown(() => parseGoogleDrivePath(raw));
      expect(err, String(raw)).toBeInstanceOf(TargetError);
      expect(err, String(raw)).toMatchObject({ code: 'invalid_input', field: 'path' });
      // The error never carries the value.
      if (typeof raw === 'string' && raw !== '') expect((err as Error).message).not.toContain(raw);
    }
  });
});

describe('parseGoogleDriveInput', () => {
  const SIGN_IN = '0f3c9a52-7d1e-4b8a-9c2f-5e6d7a8b9c0d';
  const ok = { name: '  Google Drive  ', path: '/Unraid-Backup/', uploadLimitMbit: 20, signInId: SIGN_IN };

  it('gives the input of a new Google Drive target, cleaned', () => {
    expect(parseGoogleDriveInput(ok)).toEqual({ name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: 20, signInId: SIGN_IN });
    expect(parseGoogleDriveInput({ ...ok, path: undefined, uploadLimitMbit: null }))
      .toEqual({ name: 'Google Drive', path: 'Unraid-Backup', uploadLimitMbit: null, signInId: SIGN_IN });
    expect(parseGoogleDriveInput({ ...ok, kind: 'gdrive' })).not.toHaveProperty('kind');
    const once = parseGoogleDriveInput(ok);
    expect(parseGoogleDriveInput(once)).toEqual(once);
  });

  it('refuses each field that does not fit, in the order name, path, upload limit, sign-in', () => {
    const cases: [Record<string, unknown>, string | undefined][] = [
      [{ name: '' }, 'name'], [{ name: 'x'.repeat(41) }, 'name'],
      [{ path: 'a/b' }, 'path'], [{ path: 'a/b/c/d' }, 'path'], [{ path: 5 }, 'path'],
      [{ uploadLimitMbit: 0 }, 'uploadLimitMbit'], [{ uploadLimitMbit: '20' }, 'uploadLimitMbit'],
      [{ signInId: 'abc' }, undefined],
      // Several wrong at once: the first in the order counts, also when only Google Drive's own rule refuses the folder.
      [{ name: '', path: 'a/b', uploadLimitMbit: 0, signInId: 'x' }, 'name'],
      [{ path: 'a/b', uploadLimitMbit: 0, signInId: 'x' }, 'path'],
      [{ path: 'a/b', signInId: 'x' }, 'path'],
      [{ uploadLimitMbit: 0, signInId: 'x' }, 'uploadLimitMbit'],
    ];
    for (const [over, field] of cases) {
      const err = thrown(() => parseGoogleDriveInput({ ...ok, ...over }));
      expect(err, JSON.stringify(over)).toBeInstanceOf(TargetError);
      expect((err as TargetError).code).toBe('invalid_input');
      expect((err as TargetError).field, JSON.stringify(over)).toBe(field);
      expect((err as Error).message).not.toContain('a/b');
    }
    expect(thrown(() => parseGoogleDriveInput(null))).toMatchObject({ code: 'invalid_input', field: 'name' });
  });
});
