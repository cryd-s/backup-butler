import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { originalPlace } from './destination.ts';
import { chosenPathOf, PlaceWalker } from './link-walk.ts';

/** Why symbolic links cannot be made here, or null when they can (on Linux always; on Windows only with the right to). */
function linksRefused(): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'f'), 'x');
    fs.symlinkSync(path.join(dir, 'f'), path.join(dir, 'l'), 'file');
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'unknown';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const refused = linksRefused();
/** A test with symbolic links: skipped, with the reason in its name, where fs.symlinkSync does not work. */
const linkIt = (name: string, fn: () => Promise<void>): void => {
  if (refused === null) it(name, fn);
  else it.skip(`${name} (übersprungen: fs.symlinkSync geht hier nicht, ${refused})`, fn);
};

let tmp: string;
let place: string;
let outside: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-walk-'));
  place = path.join(tmp, 'Dokumente');
  outside = path.join(tmp, 'anderswo');
  fs.mkdirSync(place);
  fs.mkdirSync(path.join(outside, 'c'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'c', 'd.txt'), 'fremd');
  fs.writeFileSync(path.join(outside, 'ziel.txt'), 'fremd');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A walker whose every lstat is counted by path. */
function countedWalker(signal = new AbortController().signal): { walker: PlaceWalker; looks: (p: string) => number } {
  const lstat = vi.fn(fsp.lstat);
  const walker = new PlaceWalker(place, { signal, lstat: lstat as unknown as typeof fsp.lstat });
  return { walker, looks: (p) => lstat.mock.calls.filter((args) => args[0] === p).length };
}

describe('PlaceWalker', () => {
  linkIt('walks each folder once and finds links and type changes at any depth', async () => {
    // A link as a folder on the way /a/b.
    fs.mkdirSync(path.join(place, 'a'));
    fs.symlinkSync(outside, path.join(place, 'a', 'b'), 'dir');
    // A link to a file at rel.
    fs.mkdirSync(path.join(place, 'f'));
    fs.symlinkSync(path.join(outside, 'ziel.txt'), path.join(place, 'f', 'verweis.txt'), 'file');
    // A file x on the way of /x/y.
    fs.writeFileSync(path.join(place, 'x'), 'datei');
    // A folder where the state has a file.
    fs.mkdirSync(path.join(place, 'g', 'ordner'), { recursive: true });
    fs.writeFileSync(path.join(place, 'g', 'datei.txt'), 'x');

    const { walker, looks } = countedWalker();
    expect(await walker.check('/a/b/c/d.txt', false)).toBe('link');
    expect(await walker.check('/a/b', true)).toBe('link');
    expect(await walker.check('/f/verweis.txt', false)).toBe('link');
    expect(await walker.check('/f/verweis.txt', null)).toBe('link');
    expect(await walker.check('/x/y', false)).toBe('type');
    expect(await walker.check('/x/y', null)).toBe('type');
    expect(await walker.check('/g/ordner', false)).toBe('type');
    expect(await walker.check('/g/datei.txt', true)).toBe('type');
    expect(await walker.check('/g/ordner', true)).toBeNull();
    expect(await walker.check('/g/datei.txt', false)).toBeNull();
    // Unknown kind of the state: only the links count at rel.
    expect(await walker.check('/g/ordner', null)).toBeNull();
    expect(await walker.check('/neu/datei', false)).toBeNull();
    expect(await walker.check('/g/neu.txt', false)).toBeNull();

    // Two checks below /a look at /a once, and never behind the link.
    expect(await walker.check('/a/b/anderes.txt', false)).toBe('link');
    expect(looks(path.join(place, 'a'))).toBe(1);
    expect(looks(path.join(place, 'a', 'b'))).toBe(1);
    expect(looks(path.join(place, 'a', 'b', 'c'))).toBe(0);
    expect(looks(path.join(place, 'g'))).toBe(1);
    expect(looks(place)).toBe(1);
  });

  linkIt('tells what lies at a path without looking behind a link or a file', async () => {
    fs.mkdirSync(path.join(place, 'a'));
    fs.symlinkSync(outside, path.join(place, 'a', 'b'), 'dir');
    fs.writeFileSync(path.join(place, 'x'), 'datei');
    fs.mkdirSync(path.join(place, 'g'));
    fs.writeFileSync(path.join(place, 'g', 'datei.txt'), 'x');
    const { walker, looks } = countedWalker();

    expect(await walker.typeAt('/')).toBe('dir');
    expect(await walker.typeAt('/g')).toBe('dir');
    expect(await walker.typeAt('/g/datei.txt')).toBe('file');
    expect(await walker.typeAt('/g/fehlt.txt')).toBe('missing');
    expect(await walker.typeAt('/fehlt/tiefer')).toBe('missing');
    // Behind the link lies a file; the walker says link and never looks there.
    expect(await walker.typeAt('/a/b/c/d.txt')).toBe('link');
    expect(await walker.typeAt('/a/b')).toBe('link');
    // Below a file nothing can lie; the walker names what blocks the way, so no caller takes it as missing.
    expect(await walker.typeAt('/x/y')).toBe('file');
    expect(looks(path.join(place, 'a', 'b', 'c'))).toBe(0);
    expect(looks(path.join(place, 'g'))).toBe(1);
  });

  linkIt('finds a link at the place itself', async () => {
    const linked = path.join(tmp, 'Verweis');
    fs.symlinkSync(outside, linked, 'dir');
    const walker = new PlaceWalker(linked, { signal: new AbortController().signal });
    expect(await walker.check('/c/d.txt', null)).toBe('link');
    expect(await walker.typeAt('/c')).toBe('link');
  });

  it('the walker walks the real place of a share link; below it every link stays refused', async () => {
    // Etappe 8 (Design 3.6): Unraid's link mnt/user/exklusiv → ../cache/exklusiv (a junction on Windows). The place is
    // shown as written, the walker gets real ?? place from originalPlace.
    const mnt = path.join(fs.realpathSync(tmp), 'mnt');
    const pool = path.join(mnt, 'cache', 'exklusiv');
    const share = path.join(mnt, 'user', 'exklusiv');
    fs.mkdirSync(path.join(pool, 'Ordner'), { recursive: true });
    fs.writeFileSync(path.join(pool, 'Ordner', 'notiz.txt'), 'x');
    fs.mkdirSync(path.dirname(share), { recursive: true });
    if (process.platform === 'win32') fs.symlinkSync(pool, share, 'junction');
    else fs.symlinkSync(path.join('..', 'cache', 'exklusiv'), share);
    fs.symlinkSync(outside, path.join(pool, 'weiter'), process.platform === 'win32' ? 'junction' : 'dir');
    const found = await originalPlace(path.join(mnt, 'user'), share);
    expect(found).toEqual({ place: share, exists: true, real: pool });
    // Walked at the written place, the link itself would end every way (Design 3.2): that is why real is taken.
    const written = new PlaceWalker(share, { signal: new AbortController().signal });
    expect(await written.check('/Ordner/notiz.txt', false)).toBe('link');
    const walker = new PlaceWalker(found.real ?? found.place, { signal: new AbortController().signal });
    expect(await walker.typeAt('/')).toBe('dir');
    expect(await walker.check('/Ordner/notiz.txt', false)).toBeNull();
    expect(await walker.check('/Ordner', true)).toBeNull();
    expect(await walker.check('/Neu/datei.txt', false)).toBeNull();
    // Below the real place every link stays refused, and nothing behind it is looked at.
    expect(await walker.check('/weiter/c/d.txt', false)).toBe('link');
    expect(await walker.typeAt('/weiter')).toBe('link');
  });

  it.skipIf(process.platform === 'win32')(
    'takes a pipe or a device where the state has a file as a type mismatch (übersprungen unter Windows: keine FIFO, kein /dev)',
    async () => {
      // Node makes no FIFO; mkfifo of coreutils does (on the CI runner).
      execFileSync('mkfifo', [path.join(place, 'rohr')]);
      const { walker } = countedWalker();
      expect(await walker.typeAt('/rohr')).toBe('other');
      expect(await walker.check('/rohr', false)).toBe('type');
      expect(await walker.check('/rohr', true)).toBe('type');
      expect(await walker.check('/rohr', null)).toBeNull();
      const dev = new PlaceWalker('/dev', { signal: new AbortController().signal });
      expect(await dev.typeAt('/null')).toBe('other');
      expect(await dev.check('/null', false)).toBe('type');
    },
  );

  it('finds nothing at a place that is not there yet', async () => {
    const { walker } = countedWalker();
    fs.rmSync(place, { recursive: true });
    expect(await walker.check('/a/b.txt', false)).toBeNull();
    expect(await walker.typeAt('/a')).toBe('missing');
  });

  it("looks through fileCall with the caller's signal", async () => {
    const stopped = new AbortController();
    const reason = new Error('angehalten');
    stopped.abort(reason);
    const { walker, looks } = countedWalker(stopped.signal);
    await expect(walker.check('/a', false)).rejects.toBe(reason);
    expect(looks(place)).toBe(0);
  });

  it('passes on an error of lstat that is not a missing entry', async () => {
    const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const walker = new PlaceWalker(place, {
      signal: new AbortController().signal,
      lstat: (async () => { throw denied; }) as unknown as typeof fsp.lstat,
    });
    await expect(walker.check('/a', false)).rejects.toBe(denied);
  });
});

describe('chosenPathOf', () => {
  it('names the chosen path a path lies under', () => {
    expect(chosenPathOf('/a/b/c', [])).toBe('/a');
    expect(chosenPathOf('/a', [])).toBe('/a');
    expect(chosenPathOf('/a/b/c', ['/a/b'])).toBe('/a/b');
    expect(chosenPathOf('/a/b', ['/x', '/a/b'])).toBe('/a/b');
    // At folder boundaries only.
    expect(chosenPathOf('/a/bc/d', ['/a/b', '/a/bc'])).toBe('/a/bc');
    expect(() => chosenPathOf('/a/bc', ['/a/b'])).toThrow(TypeError);
  });

  it('names the topmost of chosen paths that hold one another', () => {
    expect(chosenPathOf('/a/b/c', ['/a/b', '/a'])).toBe('/a');
    expect(chosenPathOf('/a/b/c', ['/a', '/a/b'])).toBe('/a');
    expect(chosenPathOf('/a/b/c', ['/a/b/c', '/a/b'])).toBe('/a/b');
  });
});
