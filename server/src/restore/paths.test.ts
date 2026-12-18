import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REL_PATH_MAX } from './caps.ts';
import { joinTree, newFolderName, placePath, relPathOf } from './paths.ts';

describe('relPathOf', () => {
  it('takes only clean relative paths', () => {
    expect(relPathOf('/Verträge/Neu.txt', { root: false })).toBe('/Verträge/Neu.txt');
    expect(relPathOf('/', { root: true })).toBe('/');
    for (const bad of ['/', '', 'a', '/a/', '//a', '/a/../b', '/./a', '/a\u0000', '/a\nb', '/\ud800', '/' + 'x'.repeat(4096), 7, null]) // F-m2: 4097 Zeichen mit '/'
      expect(relPathOf(bad, { root: false })).toBeNull();
    expect(relPathOf('/Bild [1].jpg', { root: false })).toBe('/Bild [1].jpg'); // Muster maskiert erst der Client
    expect(relPathOf('/-start.txt', { root: false })).toBe('/-start.txt');
  });

  it('takes a path of exactly REL_PATH_MAX characters and refuses the rest of the bad ones with root too', () => {
    expect(relPathOf('/' + 'x'.repeat(REL_PATH_MAX - 1), { root: false })).toBe('/' + 'x'.repeat(REL_PATH_MAX - 1));
    for (const bad of ['', 'a', '/a/', '//', '/..', '/.', '/a\u007f', undefined, {}, ['/a']]) {
      expect(relPathOf(bad, { root: true })).toBeNull();
    }
  });
});

describe('joinTree and placePath', () => {
  it('puts a relative path below the root of the tree', () => {
    expect(joinTree('/mnt/user/Dokumente', '/a')).toBe('/mnt/user/Dokumente/a');
    expect(joinTree('/mnt/user/Dokumente', '/a/b c')).toBe('/mnt/user/Dokumente/a/b c');
    expect(joinTree('/mnt/user/Dokumente', '/')).toBe('/mnt/user/Dokumente');
  });

  it('puts a relative path below the place on this disk', () => {
    const place = path.resolve('ort');
    expect(placePath(place, '/')).toBe(place);
    expect(placePath(place, '/a')).toBe(path.join(place, 'a'));
    expect(placePath(place, '/a/b c/d.txt')).toBe(path.join(place, 'a', 'b c', 'd.txt'));
  });

  it.runIf(path.sep === '\\')('never leaves the place where a backslash separates (Windows)', () => {
    const place = path.resolve('ort');
    // relPathOf takes it: on Linux a name may hold a backslash.
    expect(relPathOf('/a\\..\\..\\x', { root: false })).toBe('/a\\..\\..\\x');
    expect(() => placePath(place, '/a\\..\\..\\x')).toThrow(expect.objectContaining({ name: 'PathError', code: 'path_not_allowed' }));
    expect(() => placePath(place, '/a\\..')).toThrow(expect.objectContaining({ code: 'path_not_allowed' }));
    expect(placePath(place, '/a\\b')).toBe(path.join(place, 'a', 'b'));
  });

  it.runIf(path.sep === '/')('keeps a backslash in a name as part of it (Linux)', () => {
    expect(placePath('/mnt/user/Dokumente', '/a\\..\\..\\x')).toBe('/mnt/user/Dokumente/a\\..\\..\\x');
    expect(placePath('/mnt/user/Dokumente', '/a\\..')).toBe('/mnt/user/Dokumente/a\\..');
  });
});

describe('newFolderName', () => {
  let savedZone: string | undefined;

  beforeEach(() => {
    savedZone = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
  });
  afterEach(() => {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  });

  it('names a new folder after the state, in local time, within 255 bytes', () => {
    expect(newFolderName('Dokumente', '2026-11-28T03:12:40+01:00', 1)).toBe('Dokumente (Stand 2026-11-28 03-12)');
    expect(newFolderName('Dokumente', '2026-11-28T03:12:40+01:00', 2)).toBe('Dokumente (Stand 2026-11-28 03-12) 2');
    expect(Buffer.byteLength(newFolderName('ä'.repeat(200), '2026-11-28T03:12:40+01:00', 99))).toBeLessThanOrEqual(255);
  });

  it('names the folder (version …) in English and (Stand …) in German, with the same limit and the same number', () => {
    const time = '2026-11-28T03:12:40+01:00';
    expect(newFolderName('Dokumente', time, 1, 'en')).toBe('Dokumente (version 2026-11-28 03-12)');
    expect(newFolderName('Dokumente', time, 2, 'en')).toBe('Dokumente (version 2026-11-28 03-12) 2');
    expect(newFolderName('Dokumente', time, 1, 'de')).toBe(newFolderName('Dokumente', time, 1));
    expect(newFolderName('Dokumente', time, 3, 'de')).toBe('Dokumente (Stand 2026-11-28 03-12) 3');
    const cut = newFolderName('ä'.repeat(200), time, 99, 'en');
    expect(cut.endsWith(' (version 2026-11-28 03-12) 99')).toBe(true);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(255);
    // The longer suffix leaves less room for the name: as many whole characters as fit, no more.
    expect(Buffer.byteLength(`ä${cut}`)).toBeGreaterThan(255);
  });

  it('takes the local time of the process for a time stored in UTC, and cuts a long name at whole characters', () => {
    expect(newFolderName('Fotos', '2026-07-01T22:05:00.000Z', 1)).toBe('Fotos (Stand 2026-07-02 00-05)');
    // A character of four bytes in UTF-8, two code units in JavaScript.
    const wide = '\u{1F600}';
    const cut = newFolderName(wide.repeat(100), '2026-11-28T03:12:40+01:00', 99);
    expect(cut.endsWith(' (Stand 2026-11-28 03-12) 99')).toBe(true);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(255);
    expect(cut.isWellFormed()).toBe(true);
    // As many whole characters as fit: one more would go over.
    expect(Buffer.byteLength(`${wide}${cut}`)).toBeGreaterThan(255);
  });
});
