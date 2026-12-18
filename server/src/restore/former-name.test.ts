import { describe, expect, it } from 'vitest';
import { formerName, newestFirst } from './former-name.ts';

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);

describe('formerName', () => {
  it('names a group after the last part of the newest path', () => {
    expect(formerName([{ id: ID1, time: '2026-11-01T03:00:00+01:00', paths: ['/mnt/user/ub-test'] },
      { id: ID2, time: '2026-11-02T03:00:00+01:00', paths: ['C:\\a\\ub-test-neu'] }])).toBe('ub-test-neu');
    expect(formerName([])).toBeNull();
    // F-m6: nach Date.parse, nicht nach der Zeichenfolge (02:30 UTC liegt nach 03:00+01:00 = 02:00 UTC)
    expect(formerName([{ id: ID1, time: '2026-11-02T03:00:00.123456789+01:00', paths: ['/mnt/user/frueh'] },
      { id: ID2, time: '2026-11-02T02:30:00Z', paths: ['/mnt/user/spaet'] }])).toBe('spaet');
  });

  it('decides between equal times by the id, in either order of the list', () => {
    const a = { id: ID1, time: '2026-11-02T03:00:00+01:00', paths: ['/mnt/user/eins'] };
    const b = { id: ID2, time: '2026-11-02T02:00:00Z', paths: ['/mnt/user/zwei'] };
    expect(formerName([a, b])).toBe('zwei');
    expect(formerName([b, a])).toBe('zwei');
    expect([a, b].sort(newestFirst).map((s) => s.id)).toEqual([ID2, ID1]);
    expect([b, a].sort(newestFirst).map((s) => s.id)).toEqual([ID2, ID1]);
  });

  it('takes the last part before a trailing separator and is empty for a state without a path', () => {
    expect(formerName([{ id: ID1, time: '2026-11-02T03:00:00Z', paths: ['/mnt/user/Fotos/'] }])).toBe('Fotos');
    expect(formerName([{ id: ID1, time: '2026-11-02T03:00:00Z', paths: [] }])).toBe('');
  });
});
