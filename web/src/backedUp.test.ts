import type { OverviewItem, OverviewPair } from '@api';
import { describe, expect, it } from 'vitest';
import { backedUpCount, isBackedUp } from './backedUp.ts';
import { folderItem } from './test/overview-fixture.ts';

const pair = (state: OverviewPair['state'], lastSuccessAt: string | null, id = 't1'): OverviewPair => ({
  targetId: id, targetName: id, kind: 'local', state, lastSuccessAt, nextDueAt: null, overdueDays: state === 'overdue' ? 8 : null, upload: null, copiedFrom: null,
});
const SUCCESS = '2026-12-01T03:00:00.000Z';
const folder = (pairs: OverviewPair[], more: Partial<OverviewItem> = {}) => folderItem({ id: 'i', name: 'Fotos', pairs, ...more });

// The same rule as the server's test (overview/real.test.ts): at least one success in an effective target, and no
// effective pair failed or overdue.
describe('a folder counts as backed up', () => {
  it('with a success in a pair that is in order', () => {
    expect(isBackedUp(folder([pair('ok', SUCCESS)]))).toBe(true);
  });

  it('with a success in one target and the other still waiting for its first backup', () => {
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('waiting', null, 't2')]))).toBe(true);
  });

  it('while a first upload is not complete elsewhere, and with a pair that has unreadable files', () => {
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('first_upload', null, 't2')]))).toBe(true);
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('first_upload_paused', null, 't2')]))).toBe(true);
    expect(isBackedUp(folder([pair('unreadable', SUCCESS)]))).toBe(true);
  });

  it('not without a success anywhere', () => {
    expect(isBackedUp(folder([]))).toBe(false);
    expect(isBackedUp(folder([pair('waiting', null)]))).toBe(false);
    expect(isBackedUp(folder([pair('first_upload', null)]))).toBe(false);
  });

  it('not when an effective pair failed or is overdue, whatever the others did', () => {
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('failed', SUCCESS, 't2')]))).toBe(false);
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('overdue', '2026-11-20T03:00:00.000Z', 't2')]))).toBe(false);
  });

  it('not while a USB-Platte it ticks is missing: that counts like overdue', () => {
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('usb_missing', SUCCESS, 't2')]))).toBe(false);
    expect(isBackedUp(folder([pair('ok', SUCCESS), pair('usb_missing', null, 't2')]))).toBe(false);
  });

  it('not for an older success in a target the folder no longer ticks', () => {
    const former = folder([], { lastBackupAt: SUCCESS, formerTargets: [{ targetId: 't9', name: 'Alte Platte' }] });
    expect(isBackedUp(former)).toBe(false);
  });
});

describe('the count of the head', () => {
  it('counts only entries that are switched on', () => {
    const items = [
      folder([pair('ok', SUCCESS)], { id: 'a' }),
      folder([pair('ok', SUCCESS)], { id: 'b', enabled: false }),
      folder([pair('failed', SUCCESS)], { id: 'c' }),
      folder([pair('waiting', null)], { id: 'd' }),
    ];
    expect(backedUpCount(items)).toBe(1);
  });
});
