import { describe, expect, it } from 'vitest';
import type { LiveRun, ServerEvent } from '../api-types.ts';
import { RunEvents } from './events.ts';

const live: LiveRun = { id: 'r1', itemName: 'Dokumente', itemIndex: 1, itemCount: 2, percent: 0.5, waiting: 0 };

describe('RunEvents', () => {
  it('tells every listener', () => {
    const hub = new RunEvents();
    const a: ServerEvent[] = [];
    const b: ServerEvent[] = [];
    hub.on((e) => a.push(e));
    hub.on((e) => b.push(e));
    hub.emit({ type: 'changed', what: 'runs' });
    expect(a).toEqual([{ type: 'changed', what: 'runs' }]);
    expect(b).toEqual(a);
  });

  it('stops telling a listener that signed off', () => {
    const hub = new RunEvents();
    const seen: ServerEvent[] = [];
    const off = hub.on((e) => seen.push(e));
    hub.emit({ type: 'run', run: live });
    off();
    off();
    hub.emit({ type: 'run', run: null });
    expect(seen).toEqual([{ type: 'run', run: live }]);
  });

  it('signs off only the subscription whose sign-off was called', () => {
    const hub = new RunEvents();
    const seen: ServerEvent[] = [];
    const listener = (e: ServerEvent): void => {
      seen.push(e);
    };
    const off = hub.on(listener);
    hub.on(listener);
    off();
    hub.emit({ type: 'changed', what: 'targets' });
    expect(seen).toEqual([{ type: 'changed', what: 'targets' }]);
  });

  it('keeps telling the others when one throws', () => {
    const hub = new RunEvents();
    const seen: ServerEvent[] = [];
    hub.on(() => {
      throw new Error('kaputt');
    });
    hub.on((e) => seen.push(e));
    expect(() => hub.emit({ type: 'changed', what: 'overview' })).not.toThrow();
    expect(seen).toEqual([{ type: 'changed', what: 'overview' }]);
  });

  it('remembers the run it announced last', () => {
    const hub = new RunEvents();
    expect(hub.current()).toBeNull();
    hub.emit({ type: 'run', run: live });
    hub.emit({ type: 'changed', what: 'runs' });
    expect(hub.current()).toEqual(live);
    hub.emit({ type: 'run', run: null });
    expect(hub.current()).toBeNull();
  });
});
