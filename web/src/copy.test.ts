import type { TargetView } from '@api';
import { describe, expect, it } from 'vitest';
import { copySourceOf, firstCopySeconds } from './copy.ts';

const target = (id: string, createdAt: string, away = false): TargetView =>
  ({ id, name: id, createdAt, takesUploadLimit: away }) as TargetView;

describe('copySourceOf', () => {
  it('the source is the oldest target in the house, then over the internet, then by id', () => {
    const targets = [
      target('box', '2026-10-01T00:00:00.000Z', true),
      target('b', '2026-11-02T00:00:00.000Z'),
      target('c', '2026-11-01T00:00:00.000Z'),
      target('a', '2026-11-01T00:00:00.000Z'),
    ];
    expect(copySourceOf(['box', 'b', 'c', 'a'], targets)?.id).toBe('a');
    expect(copySourceOf(['box', 'b', 'c'], targets)?.id).toBe('c');
    expect(copySourceOf(['box', 'b'], targets)?.id).toBe('b');
    expect(copySourceOf(['box'], targets)?.id).toBe('box');
  });

  it('none ticked: null', () => {
    expect(copySourceOf([], [target('a', '2026-11-01T00:00:00.000Z')])).toBeNull();
    expect(copySourceOf(['gone'], [target('a', '2026-11-01T00:00:00.000Z')])).toBeNull();
  });
});

describe('firstCopySeconds', () => {
  it('seconds from size and limit, without a limit 10 Mbit/s', () => {
    expect(firstCopySeconds(12_500_000, 10)).toBe(10);
    expect(firstCopySeconds(125_000_000, 100)).toBe(10);
    expect(firstCopySeconds(12_500_000, null)).toBe(10);
  });
});
