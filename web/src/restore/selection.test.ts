import { describe, expect, it } from 'vitest';
import { canDownload, inTop, pathsToSend, pickable, togglePicked, type Picked } from './selection.ts';

const file = (path: string): Picked => ({ path, type: 'file' });
const dir = (path: string): Picked => ({ path, type: 'dir' });

describe('selection', () => {
  it('ticks and unticks an entry by its path', () => {
    const once = togglePicked([], file('/a.pdf'));
    expect(once).toEqual([file('/a.pdf')]);
    const twice = togglePicked(once, dir('/Verträge'));
    expect(twice).toEqual([file('/a.pdf'), dir('/Verträge')]);
    expect(togglePicked(twice, file('/a.pdf'))).toEqual([dir('/Verträge')]);
  });

  it('sends the whole folder as no paths when everything at the top is picked', () => {
    const top = [dir('/Verträge'), file('/a.pdf'), file('/b.pdf')];
    expect(pathsToSend(top, { total: 3, truncated: false, inTop: 3 })).toEqual([]);
    // A deeper pick beside the whole top changes nothing.
    expect(pathsToSend([...top, file('/Verträge/x.pdf')], { total: 3, truncated: false, inTop: 3 })).toEqual([]);
  });

  it('sends the paths when not every entry of the top is picked, also when every loaded one is', () => {
    // 500 of 1200 loaded and all of them picked: still only those 500.
    const loaded = Array.from({ length: 500 }, (_, index) => file(`/f${String(index).padStart(4, '0')}`));
    const sent = pathsToSend(loaded, { total: 1200, truncated: false, inTop: 500 });
    expect(sent).toHaveLength(500);
    expect(pathsToSend([file('/b'), file('/a')], { total: 3, truncated: false, inTop: 2 })).toEqual(['/a', '/b']);
  });

  it('never sends the whole folder when the listing of the top was cut off', () => {
    const picked = [file('/a'), file('/b')];
    expect(pathsToSend(picked, { total: 2, truncated: true, inTop: 2 })).toEqual(['/a', '/b']);
  });

  it('never makes the whole folder of nothing ticked', () => {
    expect(pathsToSend([], { total: 0, truncated: false, inTop: 0 })).toBeNull();
    expect(pathsToSend([], { total: 3, truncated: false, inTop: 3 })).toBeNull();
    expect(pathsToSend([file('/x/y')], { total: 0, truncated: false, inTop: 0 })).toEqual(['/x/y']);
  });

  it('orders the paths by their code units, whatever the order of the ticks', () => {
    expect(pathsToSend([file('/b'), file('/B'), file('/a/c'), file('/a')], { total: 9, truncated: false, inTop: 3 })).toEqual([
      '/B', '/a', '/a/c', '/b',
    ]);
  });

  it('downloads exactly one file or one folder', () => {
    expect(canDownload([])).toBe(false);
    expect(canDownload([file('/a')])).toBe(true);
    expect(canDownload([dir('/a')])).toBe(true);
    expect(canDownload([file('/a'), file('/b')])).toBe(false);
    expect(canDownload([{ path: '/l', type: 'link' }])).toBe(false);
    expect(canDownload([{ path: '/o', type: 'other' }])).toBe(false);
  });

  it('knows the top of the folder', () => {
    expect(inTop('/a')).toBe(true);
    expect(inTop('/a/b')).toBe(false);
  });

  it('takes no name with a control character alone', () => {
    expect(pickable('Mietvertrag.pdf')).toBe(true);
    expect(pickable('a\nb')).toBe(false);
    expect(pickable('a\u007fb')).toBe(false);
    expect(pickable('\ud800')).toBe(false);
  });
});
