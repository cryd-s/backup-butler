import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResult, RunScope, ServerEvent } from '../api-types.ts';
import { PING_RETRY_MS } from '../limits.ts';
import { RunEvents } from '../runs/events.ts';
import type { StoredRunSummary } from '../store/runs.ts';
import { Heartbeat, pingOf } from './heartbeat.ts';
import type { PingKind, PingResult } from './ping.ts';

const ADDRESS = 'https://hc-ping.com/geheim-123';
const ALL: RunScope = { kind: 'all' };

let clock: number;
let values: Map<string, string>;
let secrets: Map<string, string>;
let runs: { scope: RunScope; result: RunResult; finishedAt: string }[];
let sent: [string, PingKind][];
let answer: () => Promise<PingResult>;
let timers: { callback: () => void; ms: number; off: boolean }[];
let events: RunEvents;
let lines: string[];
let heartbeat: Heartbeat;

function make(): Heartbeat {
  return new Heartbeat({
    settings: { get: (key) => values.get(key) ?? null, set: (key, value) => { values.set(key, value); }, delete: (key) => { values.delete(key); } },
    secrets: { get: (name) => secrets.get(name) ?? null, set: (name, value) => { secrets.set(name, value); }, remove: (name) => { secrets.delete(name); } },
    // As the store: from is included, to is not.
    runs: { finishedBetween: (_kind, from, to) => runs.filter((run) => run.finishedAt >= from && run.finishedAt < to) as unknown as StoredRunSummary[] },
    events, log: (line) => lines.push(line), now: () => new Date(clock),
    send: (address, kind) => { sent.push([address, kind]); return answer(); },
    setTimer: (callback, ms) => {
      const timer = { callback, ms, off: false };
      timers.push(timer);
      return () => { timer.off = true; };
    },
  });
}

function ended(result: RunResult, scope: RunScope = ALL): void {
  clock += 60_000;
  runs.push({ scope, result, finishedAt: new Date(clock).toISOString() });
  clock += 1_000;
}

/** Fires the newest timer that still stands and waits for the work; its delay. */
async function fire(): Promise<number | null> {
  const timer = timers.filter((one) => !one.off).at(-1);
  if (timer === undefined) return null;
  timer.off = true;
  timer.callback();
  await heartbeat.idle();
  return timer.ms;
}

beforeEach(() => {
  clock = Date.parse('2026-12-24T03:00:00.000Z');
  values = new Map();
  secrets = new Map();
  runs = [];
  sent = [];
  answer = async () => ({ ok: true });
  timers = [];
  events = new RunEvents();
  lines = [];
  heartbeat = make();
});

describe('pingOf', () => {
  it('speaks for runs of the server, never for one entry, a continued upload or a run that was ended', () => {
    expect(pingOf({ scope: ALL, result: 'ok' })).toBe('ok');
    expect(pingOf({ scope: { kind: 'target', targetId: 't' }, result: 'warning' })).toBe('ok');
    expect(pingOf({ scope: { kind: 'area', area: 'docker' }, result: 'error' })).toBe('fail');
    expect(pingOf({ scope: { kind: 'item', itemId: 'i' }, result: 'ok' })).toBeNull();
    expect(pingOf({ scope: { kind: 'uploads' }, result: 'ok' })).toBeNull();
    expect(pingOf({ scope: ALL, result: 'cancelled' })).toBeNull();
    expect(pingOf({ scope: ALL, result: 'interrupted' })).toBeNull();
  });
});

describe('Heartbeat', () => {
  it('without an address it calls nothing', async () => {
    ended('ok');
    await heartbeat.look();
    expect(sent).toEqual([]);
    expect(heartbeat.view()).toEqual({ set: false, enabled: false, host: null, lastOkAt: null, failingSince: null, lastFailure: null });
  });

  it('tells a run once, and none of before the setting up', async () => {
    ended('error');
    heartbeat.save(ADDRESS);
    await heartbeat.look();
    expect(sent).toEqual([]);
    ended('ok');
    await heartbeat.look();
    await heartbeat.look();
    expect(sent).toEqual([[ADDRESS, 'ok']]);
    expect(heartbeat.view()).toMatchObject({ set: true, enabled: true, host: 'hc-ping.com', lastOkAt: new Date(clock).toISOString() });
  });

  it('several runs in one look: one that failed counts', async () => {
    heartbeat.save(ADDRESS);
    ended('error');
    ended('ok');
    await heartbeat.look();
    expect(sent).toEqual([[ADDRESS, 'fail']]);
  });

  it('listens to the runs, tries again after a failure, and says since when nothing arrives', async () => {
    heartbeat.save(ADDRESS);
    heartbeat.start();
    await fire();
    answer = async () => ({ ok: false, code: 'ping_unreachable' });
    ended('ok');
    events.emit({ type: 'changed', what: 'runs' });
    await fire();
    const since = new Date(clock).toISOString();
    expect(heartbeat.view()).toMatchObject({ failingSince: since, lastFailure: 'ping_unreachable', lastOkAt: null });
    clock += PING_RETRY_MS;
    expect(await fire()).toBe(PING_RETRY_MS);
    expect(heartbeat.view().failingSince).toBe(since);
    answer = async () => ({ ok: true });
    await fire();
    expect(sent).toHaveLength(3);
    expect(heartbeat.view()).toMatchObject({ failingSince: null, lastFailure: null, lastOkAt: new Date(clock).toISOString() });
    expect(await fire()).toBeNull();
  });

  it('a run not yet told is told after a restart', async () => {
    heartbeat.save(ADDRESS);
    ended('ok');
    heartbeat = make();
    heartbeat.start();
    await fire();
    expect(sent).toEqual([[ADDRESS, 'ok']]);
  });

  it('switched off it calls nothing, and switched on again it tells none of the runs between', async () => {
    heartbeat.save(ADDRESS);
    expect(heartbeat.setEnabled(false)).toBe(true);
    ended('ok');
    await heartbeat.look();
    heartbeat.setEnabled(true);
    await heartbeat.look();
    expect(sent).toEqual([]);
  });

  it('an address changed during a call keeps its own state', async () => {
    heartbeat.save(ADDRESS);
    ended('ok');
    answer = async () => { clock += 5; heartbeat.save('https://hc-ping.com/anders'); return { ok: false, code: 'ping_refused' }; };
    await heartbeat.look();
    expect(heartbeat.view()).toMatchObject({ failingSince: null, lastFailure: null });
  });

  it('removing deletes address and state; the address stands in no setting, event or line of the log', async () => {
    const seen: ServerEvent[] = [];
    events.on((event) => seen.push(event));
    heartbeat.save(ADDRESS);
    expect(JSON.stringify([[...values], seen, lines, heartbeat.view()])).not.toContain('geheim');
    expect(heartbeat.remove()).toBe(true);
    expect([values.size, secrets.size]).toEqual([0, 0]);
    expect(heartbeat.remove()).toBe(false);
  });

  it('a state that cannot be read counts as not set up; an error becomes one line without content', async () => {
    values.set('ping', '{kaputt');
    expect(heartbeat.view().set).toBe(false);
    heartbeat.save(ADDRESS);
    ended('ok');
    answer = () => Promise.reject(new Error(ADDRESS));
    await heartbeat.look();
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toContain('geheim');
  });

  it('a test calls the given address or the stored one and writes nothing', async () => {
    expect(await heartbeat.test()).toBeNull();
    expect(await heartbeat.test('https://hc-ping.com/neu')).toEqual({ ok: true });
    heartbeat.save(ADDRESS);
    const before = values.get('ping');
    await heartbeat.test();
    expect(sent).toEqual([['https://hc-ping.com/neu', 'ok'], [ADDRESS, 'ok']]);
    expect(values.get('ping')).toBe(before);
  });
});
