import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Retention } from '../api-types.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { effectiveRetention, keepPreview } from './retention.ts';

const s = (id: string, time: string) => ({ id, time });

describe('effectiveRetention', () => {
  const ITEM: Retention = { daily: 14, weekly: 8, monthly: 24 };
  const KIND: Retention = { daily: 3, weekly: 2, monthly: 6 };
  const TARGET: Retention = { daily: 7, weekly: 4, monthly: 12 };

  it('effectiveRetention: the entry, else the kind row, else the target', () => {
    expect(effectiveRetention({ retention: ITEM }, { retention: TARGET }, { retention: KIND })).toEqual(ITEM);
    expect(effectiveRetention({ retention: null }, { retention: TARGET }, { retention: KIND })).toEqual(KIND);
    expect(effectiveRetention({ retention: null }, { retention: TARGET }, { retention: null })).toEqual(TARGET);
    expect(effectiveRetention({ retention: null }, { retention: TARGET }, null)).toEqual(TARGET);
    expect(effectiveRetention({ retention: null }, { retention: TARGET })).toEqual(TARGET);
    expect(effectiveRetention({ retention: ITEM }, { retention: TARGET })).toEqual(ITEM);
  });
});

describe('keepPreview', () => {
  it('keeps the newest of each day, week and month', () => {
    const s = (id: string, time: string) => ({ id, time });
    const states = [s('a', '2026-11-29T04:00:00+01:00'), s('b', '2026-11-29T01:00:00+01:00'), s('c', '2026-11-22T04:00:00+01:00'),
      s('d', '2026-11-15T04:00:00+01:00'), s('e', '2026-10-31T04:00:00+01:00')];
    expect([...keepPreview(states, { daily: 2, weekly: 0, monthly: 0 })].sort()).toEqual(['a', 'c']);
    expect([...keepPreview(states, { daily: 0, weekly: 0, monthly: 2 })].sort()).toEqual(['a', 'e']);
    expect([...keepPreview(states, { daily: 7, weekly: 0, monthly: 0 })].sort()).toEqual(['a', 'c', 'd', 'e']);
  });

  it('keeps the oldest when a kind is not full', () => {
    const states = [s('a', '2026-11-29T04:00:00+01:00'), s('b', '2026-11-29T01:00:00+01:00')];
    expect([...keepPreview(states, { daily: 5, weekly: 0, monthly: 0 })].sort()).toEqual(['a', 'b']);
  });

  it('keeps every state when no number is set, as restic does without a rule', () => {
    const states = [s('a', '2026-11-29T04:00:00+01:00'), s('b', '2026-11-29T01:00:00+01:00')];
    expect([...keepPreview(states, { daily: 0, weekly: 0, monthly: 0 })].sort()).toEqual(['a', 'b']);
  });

  it('takes the day from the local time the state carries, not from UTC', () => {
    // a is 1 December in its own time and 30 November in UTC.
    const states = [s('a', '2026-12-01T00:30:00+01:00'), s('b', '2026-11-30T20:00:00+01:00'), s('c', '2026-11-30T10:00:00+01:00')];
    expect([...keepPreview(states, { daily: 2, weekly: 0, monthly: 0 })].sort()).toEqual(['a', 'b']);
  });

  it('orders by the instant, also across offsets and fractions of a second', () => {
    // b is the newer instant although its wall clock reads earlier; d is newer than c by less than a millisecond.
    const states = [s('a', '2026-11-29T10:00:00+01:00'), s('b', '2026-11-29T09:30:00Z'),
      s('c', '2026-11-28T10:00:00.000000100+01:00'), s('d', '2026-11-28T10:00:00.000001+01:00')];
    expect([...keepPreview(states, { daily: 2, weekly: 0, monthly: 0 })].sort()).toEqual(['b', 'd']);
  });

  it('decides between states of the same time by their id, whatever the order of the list', () => {
    const time = '2026-11-29T04:00:00+01:00';
    expect([...keepPreview([s('b', time), s('a', time)], { daily: 1, weekly: 0, monthly: 0 })]).toEqual(['a']);
    expect([...keepPreview([s('a', time), s('b', time)], { daily: 1, weekly: 0, monthly: 0 })]).toEqual(['a']);
  });

  it('counts ISO weeks across the turn of the year', () => {
    // Monday 29 December 2025 lies in week 1 of 2026, like Sunday 4 January 2026.
    const states = [s('a', '2026-01-04T12:00:00+01:00'), s('b', '2025-12-29T09:00:00+01:00'), s('c', '2025-12-28T09:00:00+01:00'),
      s('d', '2025-12-01T09:00:00+01:00')];
    expect([...keepPreview(states, { daily: 0, weekly: 2, monthly: 0 })].sort()).toEqual(['a', 'c']);
  });
});

describe('keepPreview against restic', () => {
  const binary = testResticBinary();
  const tags = '--tag=kind-folder,item-1';
  // Local times as `backup --time` takes them: across a month and a year, two on 1 January, some just after midnight.
  const times: Record<string, string> = {
    s01: '2025-11-20 10:00:00',
    s02: '2025-12-01 00:30:00',
    s03: '2025-12-15 12:00:00',
    s04: '2025-12-29 09:00:00',
    s05: '2025-12-31 23:30:00',
    s06: '2026-01-01 00:30:00',
    s07: '2026-01-01 18:00:00',
    s08: '2026-01-04 12:00:00',
    s09: '2026-01-05 00:15:00',
    s10: '2026-01-31 23:45:00',
    s11: '2026-02-01 00:20:00',
    s12: '2026-02-02 08:00:00',
  };
  let dir = '';
  let env: Record<string, string> = {};
  let repoArg = '';
  let states: { id: string; time: string }[] = [];
  /** The name in `times` of each state, by id. */
  const labelOf = new Map<string, string>();

  function restic(args: string[]): string {
    const result = runResticForTest(binary, [...args, repoArg], env);
    expect(result.status, `restic ${args[0]}: ${result.stderr}`).toBe(0);
    return result.stdout;
  }

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-keep-preview-'));
    const passwordFile = path.join(dir, 'passwort');
    fs.writeFileSync(passwordFile, 'geheim-fuer-den-test');
    const source = path.join(dir, 'quelle');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'datei.txt'), 'inhalt');
    // TZ as in the other tests that stamp times (restic reads it on Linux; on Windows it takes the system's zone).
    env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(dir, 'cache'), TZ: 'Europe/Berlin' };
    repoArg = `--repo=${path.join(dir, 'ziel')}`;
    restic(['init', '--json']);
    for (const time of Object.values(times)) restic(['backup', '--json', `--time=${time}`, tags, '--host=test', source]);
    states = (JSON.parse(restic(['snapshots', '--json', tags])) as { id: string; time: string }[])
      .map((state) => ({ id: state.id, time: state.time }));
    for (const state of states) {
      const label = Object.keys(times).find((key) => state.time.startsWith(times[key]!.replace(' ', 'T')));
      if (label !== undefined) labelOf.set(state.id, label);
    }
  }, 60_000);

  afterAll(() => {
    if (dir !== '') fs.rmSync(dir, { recursive: true, force: true });
  });

  // Three starts of the real restic: the default limit of 5 s is too short on a machine that runs other suites.
  it('matches forget --dry-run on states made with backup --time', { timeout: 30_000 }, () => {
    expect(states).toHaveLength(12);
    expect(labelOf.size).toBe(12);
    const cases: [Retention, string[]][] = [
      [{ daily: 7, weekly: 4, monthly: 12 }, ['s01', 's05', 's07', 's08', 's09', 's10', 's11', 's12']],
      [{ daily: 2, weekly: 1, monthly: 1 }, ['s11', 's12']],
      [{ daily: 0, weekly: 0, monthly: 3 }, ['s05', 's10', 's12']],
    ];
    for (const [keep, expected] of cases) {
      const groups = JSON.parse(restic([
        'forget', '--dry-run', '--json', '--group-by=', tags,
        `--keep-daily=${keep.daily}`, `--keep-weekly=${keep.weekly}`, `--keep-monthly=${keep.monthly}`,
      ])) as { keep: { id: string }[] | null }[];
      expect(groups).toHaveLength(1);
      const kept = (groups[0]!.keep ?? []).map((state) => state.id).sort();
      expect(kept, JSON.stringify(keep)).toEqual([...keepPreview(states, keep)].sort());
      expect(kept.map((id) => labelOf.get(id)).sort(), JSON.stringify(keep)).toEqual(expected);
    }
  });
});
