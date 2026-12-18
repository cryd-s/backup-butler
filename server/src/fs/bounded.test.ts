import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_ACCESS_MS, HANGING_FILE_CALLS_MAX, TimeLimitError, limitSignal } from '../limits.ts';
import { fileCall, hangingFileCalls } from './bounded.ts';

interface Held<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/** Every work held in a test; afterEach releases them all. */
let held: Held<unknown>[] = [];

/** A work that answers only when the test says so. */
function hold<T = string>(): Held<T> & { work: () => Promise<T> } {
  const entry = Promise.withResolvers<T>();
  held.push(entry as Held<unknown>);
  return { ...entry, work: () => entry.promise };
}

/** Lets the promise callbacks run without moving the fake clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  try {
    for (const entry of held) entry.resolve(undefined);
    held = [];
    await settle();
  } finally {
    vi.useRealTimers();
  }
  expect(hangingFileCalls()).toBe(0);
});

describe('fileCall', () => {
  it('settles with the work when it answers in time', async () => {
    await expect(fileCall(async () => 'answer', limitSignal(50))).resolves.toBe('answer');
    const failure = new Error('ENOENT');
    await expect(fileCall(async () => { throw failure; }, limitSignal(50))).rejects.toBe(failure);
    await expect(fileCall(async () => 7)).resolves.toBe(7);
    expect(hangingFileCalls()).toBe(0);
  });

  it('rejects when the work throws before it returns a promise', async () => {
    const failure = new Error('EACCES');
    await expect(fileCall(() => { throw failure; })).rejects.toBe(failure);
    expect(hangingFileCalls()).toBe(0);
  });

  it('gives up on a work at the signal and rejects with its reason; the late result is dropped', async () => {
    const access = hold();
    const result = fileCall(access.work, limitSignal(50));
    const outcome = expect(result).rejects.toBeInstanceOf(TimeLimitError);
    await vi.advanceTimersByTimeAsync(49);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    await expect(result).rejects.toMatchObject({ limitMs: 50 });
    access.resolve('late');
    await settle();
    expect(hangingFileCalls()).toBe(0);
  });

  it('drops a late failure of a work it gave up on, unhandled nowhere', async () => {
    const access = hold();
    const controller = new AbortController();
    const result = fileCall(access.work, controller.signal);
    const outcome = expect(result).rejects.toBe('stop');
    controller.abort('stop');
    await outcome;
    access.reject(new Error('EIO'));
    await settle();
    expect(hangingFileCalls()).toBe(0);
  });

  it('keeps the result of a work that answered before the signal aborts', async () => {
    const access = hold();
    const controller = new AbortController();
    const result = fileCall(access.work, controller.signal);
    access.resolve('first');
    await settle();
    controller.abort('stop');
    await expect(result).resolves.toBe('first');
    expect(hangingFileCalls()).toBe(0);
  });

  it('leaves no listener on the signal once the work has answered or was given up on', async () => {
    const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

    const resolved = hold();
    const resolvedSignal = new AbortController().signal;
    const resolvedResult = fileCall(resolved.work, resolvedSignal);
    expect(listeners(resolvedSignal)).toBe(1);
    resolved.resolve('answer');
    await expect(resolvedResult).resolves.toBe('answer');
    expect(listeners(resolvedSignal)).toBe(0);

    const rejected = hold();
    const rejectedSignal = new AbortController().signal;
    const rejectedResult = fileCall(rejected.work, rejectedSignal);
    const failure = new Error('EIO');
    const rejectedOutcome = expect(rejectedResult).rejects.toBe(failure);
    expect(listeners(rejectedSignal)).toBe(1);
    rejected.reject(failure);
    await rejectedOutcome;
    expect(listeners(rejectedSignal)).toBe(0);

    const abandoned = hold();
    const controller = new AbortController();
    const abandonedResult = fileCall(abandoned.work, controller.signal);
    const abandonedOutcome = expect(abandonedResult).rejects.toBe('stop');
    expect(listeners(controller.signal)).toBe(1);
    controller.abort('stop');
    await abandonedOutcome;
    abandoned.resolve('late');
    await settle();
    expect(listeners(controller.signal)).toBe(0);
  });

  it('starts nothing for a signal already aborted', async () => {
    const controller = new AbortController();
    controller.abort('stop');
    const work = vi.fn(async () => 'answer');
    await expect(fileCall(work, controller.signal)).rejects.toBe('stop');
    await expect(fileCall(work, controller.signal, { refuse: false })).rejects.toBe('stop');
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(0);
  });

  it('rejects once with the reason of the signal when the limit and the caller abort at the same moment', async () => {
    const access = hold();
    const controller = new AbortController();
    const signal = limitSignal(50, controller.signal);
    setTimeout(() => controller.abort('stop'), 50);
    const result = fileCall(access.work, signal);
    const outcome = result.then(() => 'resolved', (reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(50);
    // The limit's timer was set first, so it decides; the caller's abort comes too late to change it.
    expect(await outcome).toBe(signal.reason);
    expect(signal.reason).toBeInstanceOf(TimeLimitError);
    access.resolve('late');
    await settle();
  });

  it('counts a work as hanging from FILE_ACCESS_MS on until it settles', async () => {
    const access = hold();
    const result = fileCall(access.work);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(hangingFileCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(hangingFileCalls()).toBe(1);
    access.resolve('slow');
    await expect(result).resolves.toBe('slow');
    expect(hangingFileCalls()).toBe(0);
  });

  it('counts a work it gave up on until the work returns, and counts it down once', async () => {
    const access = hold();
    const result = fileCall(access.work, limitSignal(50));
    const outcome = expect(result).rejects.toBeInstanceOf(TimeLimitError);
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    await outcome;
    expect(hangingFileCalls()).toBe(1);
    access.resolve('late');
    await settle();
    expect(hangingFileCalls()).toBe(0);

    // Given up on only after it was counted as hanging, failing late.
    const second = hold();
    const controller = new AbortController();
    const secondResult = fileCall(second.work, controller.signal);
    const secondOutcome = expect(secondResult).rejects.toBe('stop');
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(1);
    controller.abort('stop');
    await secondOutcome;
    expect(hangingFileCalls()).toBe(1);
    second.reject(new Error('EIO'));
    await settle();
    expect(hangingFileCalls()).toBe(0);
  });

  it('refuses at once while HANGING_FILE_CALLS_MAX works hang, without starting the work', async () => {
    const accesses = Array.from({ length: HANGING_FILE_CALLS_MAX }, () => hold());
    const results = accesses.map((access) => fileCall(access.work));
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);

    const refused = vi.fn(async () => 'answer');
    const refusal = fileCall(refused);
    await expect(refusal).rejects.toBeInstanceOf(TimeLimitError);
    await expect(refusal).rejects.toMatchObject({ limitMs: FILE_ACCESS_MS });
    expect(refused).not.toHaveBeenCalled();

    accesses[0]!.resolve('freed');
    await expect(results[0]).resolves.toBe('freed');
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX - 1);
    const next = vi.fn(async () => 'next');
    await expect(fileCall(next)).resolves.toBe('next');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('counts but never refuses a work with refuse: false', async () => {
    const accesses = Array.from({ length: HANGING_FILE_CALLS_MAX }, () => hold());
    for (const access of accesses) void fileCall(access.work);
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);

    const ninth = hold();
    const ninthWork = vi.fn(ninth.work);
    const ninthResult = fileCall(ninthWork, undefined, { refuse: false });
    expect(ninthWork).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_MS);
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX + 1);

    const tenth = vi.fn(async () => 'answer');
    await expect(fileCall(tenth)).rejects.toBeInstanceOf(TimeLimitError);
    expect(tenth).not.toHaveBeenCalled();

    ninth.resolve('ninth');
    await expect(ninthResult).resolves.toBe('ninth');
    expect(hangingFileCalls()).toBe(HANGING_FILE_CALLS_MAX);
  });
});
