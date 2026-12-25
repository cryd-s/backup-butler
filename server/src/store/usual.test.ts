import { describe, expect, it } from 'vitest';
import { judge, noteUsual, oddOfPair, USUAL_KEPT, usualKey } from './usual.ts';

const GB = 1_000_000_000;
const MB = 1_000_000;

function memory(start: Record<string, string> = {}) {
  const map = new Map(Object.entries(start));
  return { map, get: (key: string) => map.get(key) ?? null, set: (key: string, value: string) => void map.set(key, value) };
}
const day = (bytes: number, seconds = 60, totalBytes = 100 * GB) => ({ bytes, seconds, totalBytes });
const usual = (n: number, bytes = 50 * MB, seconds = 60) => Array.from({ length: n }, () => ({ bytes, seconds }));

describe('what is usual for an entry in a target (Etappe 21)', () => {
  it('judges nothing before five earlier backups', () => {
    expect(judge(usual(4), day(90 * GB))).toBeNull();
    expect(judge(usual(5), day(90 * GB))).toEqual({ kind: 'grown', newBytes: 90 * GB, usualBytes: 50 * MB });
  });

  it('compares with the most of the earlier ones, so a full copy every week stays usual', () => {
    const weekly = [...usual(6), { bytes: 40 * GB, seconds: 60 }];
    expect(judge(weekly, day(40 * GB))).toBeNull();
    expect(judge(weekly, day(199 * GB, 60, 200 * GB))).toBeNull();
    expect(judge(weekly, day(200 * GB, 60, 200 * GB))).toMatchObject({ kind: 'grown' });
  });

  it('tells a small entry that is new nearly as a whole, and not a small part of a big one', () => {
    expect(judge(usual(5, MB), day(400 * MB, 60, 500 * MB))).toMatchObject({ kind: 'grown' });
    expect(judge(usual(5, MB), day(400 * MB, 60, 100 * GB))).toBeNull();
    expect(judge(usual(5, 0), day(99 * MB, 60, 99 * MB))).toBeNull();
  });

  it('tells a backup that takes three times as long and half an hour more', () => {
    expect(judge(usual(5, MB, 1200), day(MB, 4900))).toEqual({ kind: 'slow', times: 4 });
    expect(judge(usual(5, MB, 60), day(MB, 1800))).toBeNull();
    expect(judge(usual(5, MB, 3600), day(MB, 3 * 3600 - 1))).toBeNull();
    // Zero seconds before: no division by nothing.
    expect(judge(usual(5, MB, 0), day(MB, 1801))).toEqual({ kind: 'slow', times: 1801 });
  });

  it('says a jump once: what stood out is usual for the next one', () => {
    const settings = memory();
    for (let i = 0; i < 5; i += 1) expect(noteUsual(settings, 'i', 't', day(MB), false)).toBeNull();
    expect(noteUsual(settings, 'i', 't', day(50 * GB), false)).toMatchObject({ kind: 'grown' });
    expect(oddOfPair(settings, 'i', 't')).toEqual({ kind: 'grown', newBytes: 50 * GB, usualBytes: MB });
    expect(oddOfPair(settings, 'i', 'other')).toBeNull();
    expect(noteUsual(settings, 'i', 't', day(50 * GB), false)).toBeNull();
    expect(oddOfPair(settings, 'i', 't')).toBeNull();
  });

  it('remembers an expected jump without telling it, and keeps only the newest', () => {
    const settings = memory();
    for (let i = 0; i < 20; i += 1) noteUsual(settings, 'i', 't', day(i), false);
    expect(noteUsual(settings, 'i', 't', day(50 * GB), true)).toBeNull();
    const stored = JSON.parse(settings.map.get(usualKey('i', 't'))!) as { recent: { bytes: number }[] };
    expect(stored.recent).toHaveLength(USUAL_KEPT);
    expect(stored.recent.at(-1)!.bytes).toBe(50 * GB);
  });

  it.each(['', 'kaputt', '[]', '{"recent":5}', '{"recent":[null,{"bytes":"x"}],"odd":{"kind":"grown"}}'])('reads %j as nothing', (value) => {
    const settings = memory({ [usualKey('i', 't')]: value });
    expect(oddOfPair(settings, 'i', 't')).toBeNull();
    expect(noteUsual(settings, 'i', 't', day(90 * GB), false)).toBeNull();
  });
});
