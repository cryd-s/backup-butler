import { describe, expect, it } from 'vitest';
import type { SnapshotInfo } from './parse.ts';
import { statesCheck } from './states-check.ts';

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
const ID4 = '4'.repeat(64);
const TAGS = ['kind-folder', 'item-i1'] as const;

function state(id: string, time: string, change: Partial<SnapshotInfo> = {}): SnapshotInfo {
  return {
    id, time, tags: ['kind-folder', 'item-i1', 'name-dokumente'], paths: ['/mnt/user/Dokumente'], host: 'unraid', summary: null, ...change,
  };
}

describe('statesCheck', () => {
  it('statesCheck takes the three tags the runner writes and nothing more', () => {
    const ok = [state(ID1, '2026-11-01T03:00:00Z'), state(ID2, '2026-11-02T03:00:00Z', { tags: ['kind-folder', 'item-i1'] })];
    expect(statesCheck(ok, TAGS, [ID1, ID2], { host: 'unraid' })).toMatchObject({ ok: true });
    for (const tags of [
      ['kind-folder', 'item-i1', 'name-a', 'name-b'],
      ['kind-folder', 'item-i1', 'x'],
      ['kind-folder', 'name-dokumente'],
      ['kind-folder', 'item-i1', 'item-i1'],
      ['kind-folder', 'item-i1', 'item-i2'],
      ['item-i1', 'name-dokumente'],
    ]) {
      const states = [state(ID1, '2026-11-01T03:00:00Z', { tags })];
      expect(statesCheck(states, TAGS, [ID1], { host: 'unraid' }), JSON.stringify(tags)).toEqual({ ok: false, rule: 'tags', id: ID1 });
    }
  });

  it('statesCheck counts what remains on this host only', () => {
    const states = [
      state(ID1, '2026-11-01T03:00:00Z'),
      state(ID2, '2026-11-03T03:00:00Z'),
      state(ID3, '2026-11-02T03:00:00Z'),
      state(ID4, '2026-11-04T03:00:00Z', { host: 'anderer' }),
    ];
    const result = statesCheck(states, TAGS, [ID1], { host: 'unraid' });
    expect(result).toEqual({ ok: true, checked: [states[0]], remaining: [states[1], states[2]] });
  });

  it('gives the checked states in the order of the ids and the rest newest first, equal times by id', () => {
    const states = [
      state(ID1, '2026-11-01T03:00:00Z'),
      state(ID2, '2026-11-02T04:00:00+01:00'),
      state(ID3, '2026-11-02T03:00:00Z'),
      state(ID4, '2026-11-02T03:00:00Z'),
    ];
    const result = statesCheck(states, TAGS, [ID2, ID1], { host: 'unraid' });
    expect(result).toEqual({ ok: true, checked: [states[1], states[0]], remaining: [states[3], states[2]] });
  });

  it('refuses a missing id, other tags, another host or another name, and names the id', () => {
    const states = [state(ID1, '2026-11-01T03:00:00Z'), state(ID2, '2026-11-02T03:00:00Z', { paths: ['/mnt/user/Dokumente-neu'] })];
    expect(statesCheck(states, TAGS, [ID1, ID3], { host: 'unraid' })).toEqual({ ok: false, rule: 'missing', id: ID3 });
    const tagged = [...states, state(ID3, '2026-11-03T03:00:00Z', { tags: ['kind-folder', 'item-i1', 'x'] })];
    expect(statesCheck(tagged, TAGS, [ID1, ID3], { host: 'unraid' })).toEqual({ ok: false, rule: 'tags', id: ID3 });
    const foreign = [...states, state(ID3, '2026-11-03T03:00:00Z', { host: 'anderer' })];
    expect(statesCheck(foreign, TAGS, [ID3], { host: 'unraid' })).toEqual({ ok: false, rule: 'host', id: ID3 });
    // The newest state of this host names the group: "Dokumente-neu", not "Dokumente".
    expect(statesCheck(states, TAGS, [ID1], { host: 'unraid', name: 'Dokumente' })).toEqual({ ok: false, rule: 'name', id: ID1 });
    expect(statesCheck(states, TAGS, [ID1], { host: 'unraid', name: 'Dokumente-neu' })).toMatchObject({ ok: true });
  });

  it('takes the name from the states of this host only and compares it in NFC', () => {
    const states = [
      state(ID1, '2026-11-01T03:00:00Z', { paths: ['/mnt/user/Vertra\u0308ge'] }),
      state(ID2, '2026-11-05T03:00:00Z', { paths: ['/mnt/user/Fremd'], host: 'anderer' }),
    ];
    expect(statesCheck(states, TAGS, [ID1], { host: 'unraid', name: 'Vertr\u00e4ge' })).toMatchObject({ ok: true });
    expect(statesCheck(states, TAGS, [ID1], { host: 'unraid', name: 'Fremd' })).toEqual({ ok: false, rule: 'name', id: ID1 });
  });
});
