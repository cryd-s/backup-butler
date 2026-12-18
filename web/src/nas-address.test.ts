import { describe, expect, it } from 'vitest';
import { splitNasAddress } from './nas-address.ts';

describe('splitNasAddress', () => {
  it('splits a whole address into device, share and folder', () => {
    expect(splitNasAddress('\\\\nas\\backup')).toEqual({ host: 'nas', share: 'backup', path: null });
    expect(splitNasAddress('\\\\192.168.1.20\\backup\\unraid\\alt')).toEqual({ host: '192.168.1.20', share: 'backup', path: 'unraid/alt' });
  });

  it('takes the other ways to write it the same', () => {
    const same = { host: 'nas', share: 'backup', path: null };
    for (const raw of ['//nas/backup/', 'smb://nas/backup', 'SMB://nas/backup', 'nas\\backup', '  \\\\nas\\backup\\  ']) {
      expect(splitNasAddress(raw), raw).toEqual(same);
    }
  });

  it('gives null where there is nothing to spread', () => {
    for (const raw of ['nas', '\\\\nas', '\\\\nas\\', 'smb://nas', '']) {
      expect(splitNasAddress(raw), raw).toBeNull();
    }
  });

  it('leaves out empty parts', () => {
    expect(splitNasAddress('\\\\nas\\\\backup')).toEqual({ host: 'nas', share: 'backup', path: null });
  });
});
