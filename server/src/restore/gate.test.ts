import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadGate, TargetBusyError, type Lease } from './gate.ts';

const DRAIN_MS = 30_000;
const WAIT_MS = 10_000;
const ABORT_WAIT_MS = 25_000;

let lines: string[];

function gateFor(readsPerTarget: (targetId: string) => number = (id) => (id === 'box' ? 1 : 2)): ReadGate {
  return new ReadGate({ drainMs: DRAIN_MS, waitMs: WAIT_MS, abortWaitMs: ABORT_WAIT_MS, readsPerTarget, log: (line) => lines.push(line) });
}

/** Where a promise stands now, without waiting for it. */
async function stateOf<T>(promise: Promise<T>): Promise<{ value: T } | { err: unknown } | 'pending'> {
  const pending = Symbol('pending');
  const result = await Promise.race([
    promise.then((value) => ({ value }), (err: unknown) => ({ err })),
    Promise.resolve().then(() => Promise.resolve()).then(() => pending),
  ]);
  return result === pending ? 'pending' : (result as { value: T } | { err: unknown });
}

/** A promise that never rejects unhandled: its outcome is read with stateOf. */
function settled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  lines = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ReadGate', () => {
  it('allows one read per target over the internet and two in the house, then target_busy', async () => {
    const gate = gateFor();

    // In the house: two come in, the third waits and comes in at a leave.
    const a = await gate.enter('platte');
    const b = await gate.enter('platte');
    const c = settled(gate.enter('platte'));
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(await stateOf(c)).toBe('pending');
    a.leave();
    const third = await c;
    expect(third.signal.aborted).toBe(false);

    // The fourth waits WAIT_MS and is turned away.
    const d = settled(gate.enter('platte'));
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(await stateOf(d)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const refused = await stateOf(d);
    expect(refused).toHaveProperty('err');
    expect((refused as { err: unknown }).err).toBeInstanceOf(TargetBusyError);
    expect((refused as { err: TargetBusyError }).err.targetId).toBe('platte');

    // Over the internet the same with one, and each target counts for itself.
    const box = await gate.enter('box');
    const other = await gate.enter('zweite-box');
    const waiting = settled(gate.enter('box'));
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(await stateOf(waiting)).toBe('pending');
    box.leave();
    // Leaving twice frees no second place.
    box.leave();
    const next = await waiting;
    const late = settled(gate.enter('box'));
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect((await stateOf(late) as { err: unknown }).err).toBeInstanceOf(TargetBusyError);

    for (const lease of [b, third, other, next]) lease.leave();
    expect(gate.closed('platte')).toBe(false);
  });

  it('lets a waiting read go when its own signal aborts, and aborts a lease with it', async () => {
    const gate = gateFor();
    const held = await gate.enter('box');
    const request = new AbortController();
    const waiting = settled(gate.enter('box', request.signal));
    const reason = new Error('Anfrage beendet');
    request.abort(reason);
    expect(await stateOf(waiting)).toEqual({ err: reason });
    held.leave();

    const mine = new AbortController();
    const lease = await gate.enter('box', mine.signal);
    mine.abort(reason);
    expect(lease.signal.aborted).toBe(true);
    expect(lease.signal.reason).toBe(reason);
    lease.leave();
    await expect(gate.enter('box', mine.signal)).rejects.toBe(reason);
    (await gate.enter('box')).leave();
  });

  it('closes the gate, waits for the reads, aborts the rest and opens it again after a failure', async () => {
    const gate = gateFor();
    const first = await gate.enter('platte');
    const second = await gate.enter('platte');
    // One waits for a place already when the gate closes.
    const waiting = settled(gate.enter('platte'));

    let closedAt: 'pending' | 'done' = 'pending';
    const work = async (): Promise<void> => {
      await gate.close('platte');
      closedAt = 'done';
      try {
        throw new Error('Löschen gescheitert');
      } finally {
        gate.open('platte');
      }
    };
    const working = settled(work());

    expect(gate.closed('platte')).toBe(true);
    expect((await stateOf(waiting) as { err: unknown }).err).toBeInstanceOf(TargetBusyError);
    await expect(gate.enter('platte')).rejects.toBeInstanceOf(TargetBusyError);

    // One read ends after 10 s.
    await vi.advanceTimersByTimeAsync(10_000);
    first.leave();
    expect(closedAt).toBe('pending');
    // The other gets its signal aborted after DRAIN_MS, not before.
    await vi.advanceTimersByTimeAsync(DRAIN_MS - 10_000 - 1);
    expect(second.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.signal.aborted).toBe(true);
    expect(closedAt).toBe('pending');
    // close settles once it has left.
    await vi.advanceTimersByTimeAsync(1000);
    expect(closedAt).toBe('pending');
    second.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(closedAt).toBe('done');

    await expect(working).rejects.toThrow('Löschen gescheitert');
    expect(gate.closed('platte')).toBe(false);
    const again = await gate.enter('platte');
    expect(again.signal.aborted).toBe(false);
    again.leave();
    expect(lines).toEqual([]);
  });

  it('settles close at once when no one reads', async () => {
    const gate = gateFor();
    (await gate.enter('platte')).leave();
    let done = false;
    void gate.close('platte').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    gate.open('platte');
    expect(gate.closed('platte')).toBe(false);
  });

  it('opens again only when every close has opened', async () => {
    const gate = gateFor();
    await gate.close('platte');
    await gate.close('platte');
    gate.open('platte');
    expect(gate.closed('platte')).toBe(true);
    await expect(gate.enter('platte')).rejects.toBeInstanceOf(TargetBusyError);
    // Another target is not touched.
    const other = await gate.enter('zweite-platte');
    other.leave();
    gate.open('platte');
    expect(gate.closed('platte')).toBe(false);
    (await gate.enter('platte')).leave();
    // An open without a close counts nothing in advance.
    gate.open('platte');
    await gate.close('platte');
    expect(gate.closed('platte')).toBe(true);
    gate.open('platte');
  });

  // Etappe 13 (B5): the walk of a state in the background has a place of its own.
  it('lends one place in the background beside a full gate, none while closed or one is out', async () => {
    const gate = gateFor();
    const one = await gate.enter('box');
    const background = gate.enterBackground('box');
    expect(background).not.toBeNull();
    expect(background!.signal.aborted).toBe(false);
    // A second is refused; it is no read: a read still comes in once the read before it left, and does not wait for it.
    expect(gate.enterBackground('box')).toBeNull();
    one.leave();
    const read = await gate.enter('box');
    read.leave();
    // Leaving it frees it again, once.
    background!.leave();
    background!.leave();
    const again = gate.enterBackground('box');
    expect(again).not.toBeNull();
    again!.leave();

    // None while the gate is closed.
    await gate.close('box');
    expect(gate.enterBackground('box')).toBeNull();
    gate.open('box');
    const after = gate.enterBackground('box');
    expect(after).not.toBeNull();
    after!.leave();
    // Each target has its own.
    const a = gate.enterBackground('platte');
    const b = gate.enterBackground('box');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    a!.leave();
    b!.leave();
  });

  it('ends the place in the background at once when the gate closes, and waits for it to leave', async () => {
    const gate = gateFor();
    const background = gate.enterBackground('platte')!;
    let done = false;
    void gate.close('platte').then(() => { done = true; });
    // No while for it as for a read: what it reads is only kept for later, and the work that closes must not wait for it.
    await vi.advanceTimersByTimeAsync(0);
    expect(background.signal.aborted).toBe(true);
    expect(background.signal.reason).toBeInstanceOf(TargetBusyError);
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    background.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    gate.open('platte');

    // A read beside it keeps its while: only the place in the background ends at once.
    const read = await gate.enter('platte');
    const beside = gate.enterBackground('platte')!;
    let shut = false;
    void gate.close('platte').then(() => { shut = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(beside.signal.aborted).toBe(true);
    expect(read.signal.aborted).toBe(false);
    beside.leave();
    await vi.advanceTimersByTimeAsync(DRAIN_MS - 1);
    expect(read.signal.aborted).toBe(false);
    expect(shut).toBe(false);
    read.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(shut).toBe(true);
    gate.open('platte');
    expect(lines).toEqual([]);

    // One that does not leave: close waits only ABORT_WAIT_MS, and counts it in its line.
    const stuck = gate.enterBackground('platte')!;
    let closed = false;
    void gate.close('platte').then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(DRAIN_MS + ABORT_WAIT_MS - 1);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(true);
    expect(lines).toEqual(['Tor: 1 Lesende nach dem Abbruch nicht beendet']);
    stuck.leave();
    gate.open('platte');
    expect(gate.closed('platte')).toBe(false);
  });

  it('aborts a read with target_busy and waits for it only so long', async () => {
    const gate = gateFor();
    const stuck: Lease = await gate.enter('platte');
    let done = false;
    void gate.close('platte').then(() => { done = true; });

    await vi.advanceTimersByTimeAsync(DRAIN_MS);
    expect(stuck.signal.aborted).toBe(true);
    expect(stuck.signal.reason).toBeInstanceOf(TargetBusyError);
    expect((stuck.signal.reason as TargetBusyError).targetId).toBe('platte');

    await vi.advanceTimersByTimeAsync(ABORT_WAIT_MS - 1);
    expect(done).toBe(false);
    expect(lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(lines).toEqual(['Tor: 1 Lesende nach dem Abbruch nicht beendet']);
    expect(gate.closed('platte')).toBe(true);

    // It may still leave later; the gate opens all the same.
    stuck.leave();
    gate.open('platte');
    (await gate.enter('platte')).leave();
  });
});
