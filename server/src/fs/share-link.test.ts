import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resticPathOf, shareLinkAt, sharesRootOf, throughShareLink } from './share-link.ts';

// The one rule of Design 3.3 with real links: a symbolic link under Linux (relative or absolute, as given), a junction
// under Windows (no rights needed there; Windows makes its target absolute). Skipped only on Windows when the machine
// cannot make one, with the reason in the name; under Linux never.

function linkRefused(): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-share-probe-'));
  try {
    fs.mkdirSync(path.join(dir, 'a'));
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), process.platform === 'win32' ? 'junction' : 'dir');
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const refused = process.platform === 'win32' ? linkRefused() : null;
const linkIt = refused === null ? it : it.skip;
const why = refused === null ? '' : ` (übersprungen: dieser Rechner legt keinen Verweis an, ${refused})`;

/** A link to a folder at `at`: as given under Linux; a junction (absolute) under Windows. */
function link(target: string, at: string): void {
  if (process.platform === 'win32') fs.symlinkSync(path.resolve(path.dirname(at), target), at, 'junction');
  else fs.symlinkSync(target, at);
}

describe('share links of Unraid', () => {
  let tmp: string;
  let mnt: string;
  let user: string;

  const made = (...parts: string[]): string => {
    const dir = path.join(mnt, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-share-')));
    mnt = path.join(tmp, 'mnt');
    user = made('user');
    made('cache', 'exklusiv', 'innen');
    fs.writeFileSync(path.join(mnt, 'cache', 'exklusiv', 'Notiz.txt'), 'x');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sharesRootOf is user below dataRoot', () => {
    expect(sharesRootOf(mnt)).toBe(path.join(mnt, 'user'));
  });

  linkIt(`shareLinkAt finds the share link of Unraid, absolute and relative${why}`, async () => {
    made('nvme', 'Spiele');
    link(path.join(mnt, 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    link(path.join('..', 'nvme', 'Spiele'), path.join(user, 'Spiele'));
    expect(await shareLinkAt(user, mnt, path.join(user, 'exklusiv'))).toEqual({ real: path.join(mnt, 'cache', 'exklusiv'), pool: 'cache' });
    expect(await shareLinkAt(user, mnt, path.join(user, 'Spiele'))).toEqual({ real: path.join(mnt, 'nvme', 'Spiele'), pool: 'nvme' });
    // A plain folder, nothing there, the root itself: no share link.
    made('user', 'Dokumente');
    expect(await shareLinkAt(user, mnt, path.join(user, 'Dokumente'))).toBeNull();
    expect(await shareLinkAt(user, mnt, path.join(user, 'fehlt'))).toBeNull();
    expect(await shareLinkAt(user, mnt, user)).toBeNull();
  });

  describe('every other link is refused', () => {
    linkIt(`wrong name${why}`, async () => {
      link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'anders'));
      expect(await shareLinkAt(user, mnt, path.join(user, 'anders'))).toBeNull();
    });

    linkIt(`pool in SKIP_UNDER_MNT${why}`, async () => {
      for (const skipped of ['disks', 'remotes', 'user0', 'addons', 'rootshare']) {
        made(skipped, `von-${skipped}`);
        link(path.join('..', skipped, `von-${skipped}`), path.join(user, `von-${skipped}`));
        expect(await shareLinkAt(user, mnt, path.join(user, `von-${skipped}`)), skipped).toBeNull();
      }
    });

    linkIt(`pool is itself a link${why}`, async () => {
      // A pool that is a link out of dataRoot, and one into a folder of a real pool: the real path is not <pool>/<name>.
      const outside = path.join(tmp, 'aussen');
      fs.mkdirSync(path.join(outside, 'raus'), { recursive: true });
      link(outside, path.join(mnt, 'scheinpool'));
      link(path.join('..', 'scheinpool', 'raus'), path.join(user, 'raus'));
      expect(await shareLinkAt(user, mnt, path.join(user, 'raus'))).toBeNull();
      made('cache', 'tiefer', 'tief');
      link(path.join(mnt, 'cache', 'tiefer'), path.join(mnt, 'zwischen'));
      link(path.join('..', 'zwischen', 'tief'), path.join(user, 'tief'));
      expect(await shareLinkAt(user, mnt, path.join(user, 'tief'))).toBeNull();
    });

    linkIt(`link one level deeper${why}`, async () => {
      made('user', 'Ebene');
      made('cache', 'exklusiv2');
      link(path.join(mnt, 'cache', 'exklusiv2'), path.join(user, 'Ebene', 'exklusiv2'));
      expect(await shareLinkAt(user, mnt, path.join(user, 'Ebene', 'exklusiv2'))).toBeNull();
      expect(await throughShareLink(user, mnt, path.join(user, 'Ebene', 'exklusiv2', 'x'))).toBeNull();
    });

    linkIt(`target is a file${why}`, async () => {
      fs.writeFileSync(path.join(mnt, 'cache', 'datei'), 'x');
      try {
        link(path.join('..', 'cache', 'datei'), path.join(user, 'datei'));
      } catch {
        // Windows may refuse a junction to a file: then there is no link to find at all.
      }
      expect(await shareLinkAt(user, mnt, path.join(user, 'datei'))).toBeNull();
    });

    linkIt(`link out of sharesRoot${why}`, async () => {
      const outside = path.join(tmp, 'woanders', 'raus');
      fs.mkdirSync(outside, { recursive: true });
      link(outside, path.join(user, 'raus'));
      expect(await shareLinkAt(user, mnt, path.join(user, 'raus'))).toBeNull();
      expect(await throughShareLink(user, mnt, path.join(user, 'raus'))).toBeNull();
      // Review r2 M2: restic never gets a link; a link that is no share link is refused (before: as written).
      await expect(resticPathOf(user, path.join(user, 'raus'))).rejects.toMatchObject({ name: 'PathError', code: 'path_not_allowed' });
    });

    linkIt(`pool is basename(sharesRoot)${why}`, async () => {
      // A sharesRoot beside dataRoot, named like a folder of dataRoot: its link into that folder is no share link.
      const shares = path.join(tmp, 'freigaben');
      fs.mkdirSync(shares);
      made('freigaben', 'Fotos');
      link(path.join(mnt, 'freigaben', 'Fotos'), path.join(shares, 'Fotos'));
      expect(await shareLinkAt(shares, mnt, path.join(shares, 'Fotos'))).toBeNull();
    });
  });

  linkIt(`throughShareLink maps a written path below the link to its real path, else null${why}`, async () => {
    link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    made('user', 'Dokumente');
    const real = path.join(mnt, 'cache', 'exklusiv');
    expect(await throughShareLink(user, mnt, path.join(user, 'exklusiv'))).toBe(real);
    expect(await throughShareLink(user, mnt, path.join(user, 'exklusiv', 'innen'))).toBe(path.join(real, 'innen'));
    expect(await throughShareLink(user, mnt, path.join(user, 'exklusiv', 'fehlt', 'tief'))).toBe(path.join(real, 'fehlt', 'tief'));
    expect(await throughShareLink(user, mnt, path.join(user, 'Dokumente', 'x'))).toBeNull();
    expect(await throughShareLink(user, mnt, user)).toBeNull();
    expect(await throughShareLink(user, mnt, path.join(mnt, 'cache', 'exklusiv'))).toBeNull();
  });

  linkIt(`B11 resticPathOf gives the real path for exactly the link, the written path below it and for a plain folder${why}`, async () => {
    link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    made('user', 'Dokumente');
    expect(await resticPathOf(user, path.join(user, 'exklusiv'))).toBe(path.join(mnt, 'cache', 'exklusiv'));
    expect(await resticPathOf(user, path.join(user, 'exklusiv', 'innen'))).toBe(path.join(user, 'exklusiv', 'innen'));
    expect(await resticPathOf(user, path.join(user, 'exklusiv', 'Notiz.txt'))).toBe(path.join(user, 'exklusiv', 'Notiz.txt'));
    expect(await resticPathOf(user, path.join(user, 'Dokumente'))).toBe(path.join(user, 'Dokumente'));
    // Outside the shares (a pool path, the meta folder of a container) and the root itself: as written.
    expect(await resticPathOf(user, path.join(mnt, 'cache', 'exklusiv'))).toBe(path.join(mnt, 'cache', 'exklusiv'));
    expect(await resticPathOf(user, path.join(tmp, 'shm', 'container', 'x'))).toBe(path.join(tmp, 'shm', 'container', 'x'));
    expect(await resticPathOf(user, user)).toBe(user);
  });

  linkIt(`M2 resticPathOf refuses the share link when the second look fails, never hands on the link${why}`, async () => {
    link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    const share = path.join(user, 'exklusiv');
    const failing = (code: string): Error => Object.assign(new Error(`${code} (Test)`), { code });
    // The pool went away between the check of the folder and this look: the link is there, its target is not.
    vi.spyOn(fsp, 'realpath').mockRejectedValue(failing('ENOENT'));
    await expect(resticPathOf(user, share)).rejects.toMatchObject({ name: 'PathError', code: 'path_not_allowed' });
    vi.restoreAllMocks();
    // The disk answers EIO at the link itself.
    vi.spyOn(fsp, 'lstat').mockRejectedValue(failing('EIO'));
    await expect(resticPathOf(user, share)).rejects.toMatchObject({ name: 'PathError', code: 'path_not_allowed' });
    vi.restoreAllMocks();
    // Both looks answer again: the real path.
    expect(await resticPathOf(user, share)).toBe(path.join(mnt, 'cache', 'exklusiv'));
  });

  linkIt(`an aborted signal is thrown, not taken for no link${why}`, async () => {
    link(path.join('..', 'cache', 'exklusiv'), path.join(user, 'exklusiv'));
    const stop = new AbortController();
    stop.abort(new Error('abgebrochen'));
    await expect(shareLinkAt(user, mnt, path.join(user, 'exklusiv'), stop.signal)).rejects.toThrow('abgebrochen');
    await expect(resticPathOf(user, path.join(user, 'exklusiv'), stop.signal)).rejects.toThrow('abgebrochen');
  });
});
