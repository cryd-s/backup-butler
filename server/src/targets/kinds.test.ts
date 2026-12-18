import { describe, expect, it } from 'vitest';
import type { TargetKind } from '../api-types.ts';
import { INTERNET_KINDS, SIGNIN_KINDS, compareRunOrder, isInternetKind, isPathKind, isSignInKind, resticDetailOfTwo } from './kinds.ts';

const ALL: readonly TargetKind[] = ['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3'];

describe('kinds', () => {
  it('signs in in the browser for OneDrive and Google Drive', () => {
    expect([...SIGNIN_KINDS]).toEqual(['onedrive', 'gdrive']);
    expect(ALL.filter(isSignInKind)).toEqual(['onedrive', 'gdrive']);
  });

  it('knows which kinds go over the internet and which have a path', () => {
    expect([...INTERNET_KINDS].sort()).toEqual(['gdrive', 'onedrive', 's3', 'sftp', 'storagebox']);
    expect(ALL.filter(isInternetKind)).toEqual(['storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);
    expect(ALL.filter(isPathKind)).toEqual(['local', 'usb']);
  });

  it('orders targets in the house first, then by age', () => {
    const local = { kind: 'local', createdAt: '2026-12-02T00:00:00.000Z', id: 'a' } as const;
    const box = { kind: 'storagebox', createdAt: '2026-12-01T00:00:00.000Z', id: 'b' } as const;
    const sftp = { kind: 'sftp', createdAt: '2026-11-30T00:00:00.000Z', id: 'c' } as const;
    expect([box, sftp, local].sort(compareRunOrder).map((t) => t.kind)).toEqual(['local', 'sftp', 'storagebox']);
    expect([local, box, sftp].sort(compareRunOrder).map((t) => t.kind)).toEqual(['local', 'sftp', 'storagebox']);
  });

  it('orders targets of the same age by id, and a NAS with the house', () => {
    const at = '2026-12-01T00:00:00.000Z';
    const list = [
      { kind: 'storagebox', createdAt: at, id: 'b' },
      { kind: 'nas', createdAt: '2026-12-05T00:00:00.000Z', id: 'z' },
      { kind: 's3', createdAt: at, id: 'a' },
      { kind: 'usb', createdAt: at, id: 'y' },
    ] as const;
    expect([...list].sort(compareRunOrder).map((t) => t.id)).toEqual(['y', 'z', 'a', 'b']);
    expect(compareRunOrder(list[0], list[0])).toBe(0);
  });
});

describe('resticDetailOfTwo', () => {
  it('gives the text only when both targets are paths', () => {
    expect(resticDetailOfTwo('local', 'usb', 'text')).toBe('text');
    expect(resticDetailOfTwo('local', 'storagebox', 'text')).toBeNull();
    expect(resticDetailOfTwo('storagebox', 'local', 'text')).toBeNull();
    expect(resticDetailOfTwo('nas', 'local', 'text')).toBeNull();
    expect(resticDetailOfTwo('onedrive', 'gdrive', 'text')).toBeNull();
  });
});
