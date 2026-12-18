import { describe, expect, it } from 'vitest';
import { absoluteOf, outermost, relativeTo } from './excludePaths.ts';

describe('relativeTo', () => {
  it('gives the part behind the root, joined with a slash', () => {
    expect(relativeTo('/mnt/user/appdata/plex', '/mnt/user/appdata/plex/Cache/Metadata')).toBe('Cache/Metadata');
    expect(relativeTo('/mnt/user/appdata/plex', '/mnt/user/appdata/plex/Cache')).toBe('Cache');
  });

  it('reads a root and a path with backslashes the same way, and a mixture', () => {
    expect(relativeTo('C:\\demo\\medien', 'C:\\demo\\medien\\Cache\\Metadata')).toBe('Cache/Metadata');
    expect(relativeTo('C:\\demo\\medien', 'C:\\demo\\medien/Cache')).toBe('Cache');
  });

  it('ignores a separator at the end of the root and doubled separators', () => {
    expect(relativeTo('/mnt/user/medien/', '/mnt/user/medien/Cache')).toBe('Cache');
    expect(relativeTo('/mnt/user/medien', '/mnt/user/medien//Cache/')).toBe('Cache');
  });

  it('is null for the root itself, for a path outside, and for a folder that only starts with the root name', () => {
    expect(relativeTo('/mnt/user/medien', '/mnt/user/medien')).toBeNull();
    expect(relativeTo('/mnt/user/medien', '/mnt/user/appdata/plex')).toBeNull();
    expect(relativeTo('/mnt/user/medien', '/mnt/user/medien-alt/Cache')).toBeNull();
  });
});

describe('absoluteOf', () => {
  it('puts the parts behind the root with the separator the root uses', () => {
    expect(absoluteOf('/mnt/user/medien', 'Cache/Metadata')).toBe('/mnt/user/medien/Cache/Metadata');
    expect(absoluteOf('C:\\demo\\medien', 'Cache/Metadata')).toBe('C:\\demo\\medien\\Cache\\Metadata');
  });

  it('does not double the separator at the end of the root', () => {
    expect(absoluteOf('/mnt/user/medien/', 'Cache')).toBe('/mnt/user/medien/Cache');
    expect(absoluteOf('C:\\demo\\medien\\', 'Cache')).toBe('C:\\demo\\medien\\Cache');
  });

  it('undoes relativeTo', () => {
    for (const root of ['/mnt/user/medien', 'C:\\demo\\medien']) {
      expect(relativeTo(root, absoluteOf(root, 'a/b c/d'))).toBe('a/b c/d');
    }
  });
});

describe('outermost', () => {
  it('drops a path that lies in another of the list, whatever the order', () => {
    expect(outermost(['/m/a/b', '/m/a', '/m/c'])).toEqual(['/m/a', '/m/c']);
    expect(outermost(['/m/a', '/m/a/b/c'])).toEqual(['/m/a']);
  });

  it('keeps a folder whose name only starts like another', () => {
    expect(outermost(['/m/a', '/m/ab'])).toEqual(['/m/a', '/m/ab']);
  });

  it('keeps one of two equal paths, and compares across both separators', () => {
    expect(outermost(['/m/a', '/m/a'])).toEqual(['/m/a']);
    expect(outermost(['C:\\m\\a', 'C:\\m\\a\\b'])).toEqual(['C:\\m\\a']);
  });
});
