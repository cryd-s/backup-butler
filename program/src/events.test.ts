import { describe, expect, it, vi } from 'vitest';
import type { LiveRun } from '../../server/src/api-types.ts';
import { frame, ProgramEvents } from './events.ts';

const RUN: LiveRun = { id: 'r1', itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0 };

describe('frame', () => {
  it('writes the frames the page\'s stream reads', () => {
    expect(frame({ type: 'changed', what: 'runs' })).toBe('event: changed\ndata: {"what":"runs"}\n\n');
    expect(frame({ type: 'run', run: null })).toBe('event: run\ndata: null\n\n');
    expect(frame({ type: 'run', run: RUN })).toBe(`event: run\ndata: ${JSON.stringify(RUN)}\n\n`);
  });
});

describe('ProgramEvents', () => {
  it('tells every listener, keeps the run announced last and skips a listener that throws', () => {
    const events = new ProgramEvents();
    expect(events.current()).toBeNull();
    const broken = vi.fn(() => {
      throw new Error('gone');
    });
    const heard = vi.fn();
    events.on(broken);
    const signOff = events.on(heard);
    events.emit({ type: 'run', run: RUN });
    expect(events.current()).toEqual(RUN);
    expect(heard).toHaveBeenCalledWith({ type: 'run', run: RUN });
    expect(broken).toHaveBeenCalledTimes(1);

    events.emit({ type: 'changed', what: 'runs' });
    expect(events.current()).toEqual(RUN);
    signOff();
    events.emit({ type: 'run', run: null });
    expect(heard).toHaveBeenCalledTimes(2);
    expect(events.current()).toBeNull();
  });
});
