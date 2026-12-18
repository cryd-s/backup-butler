import fsp from 'node:fs/promises';
import { fileCall } from '../fs/bounded.ts';
import { placePath } from './paths.ts';

// Nie durch eine Verknüpfung (Spec 3.3, Prüfung Q2): before a restore writes to the old place, the part of each
// entry's way that is there already is walked from the top with lstat, the place itself included. Only reads, and
// never looks behind a link or below something that is no folder. Etappe 8 (Design 3.6): a place at or below a share
// link of Unraid is handed over as its real path (OriginalPlace.real), so the walker never meets that link; below the
// real place every link stays refused.

export type SkipReason = 'link' | 'type';
export type LocalType = 'missing' | 'dir' | 'file' | 'link' | 'other';

function typeOf(stats: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): LocalType {
  if (stats.isSymbolicLink()) return 'link';
  if (stats.isDirectory()) return 'dir';
  return stats.isFile() ? 'file' : 'other';
}

/** The relative paths from the place down to rel: '/a/b' → ['/', '/a', '/a/b']. */
function wayTo(rel: string): string[] {
  const way = ['/'];
  if (rel === '/') return way;
  let prefix = '';
  for (const part of rel.slice(1).split('/')) {
    prefix += `/${part}`;
    way.push(prefix);
  }
  return way;
}

export class PlaceWalker {
  private readonly place: string;
  private readonly signal: AbortSignal;
  private readonly lstat: typeof fsp.lstat;
  /** What lies at each relative path looked at so far; a look still out is shared. */
  private readonly seen = new Map<string, Promise<LocalType>>();

  /** Jeder Ordner vor Ort wird einmal mit lstat angesehen und gemerkt; jeder Aufruf über fileCall mit `signal`, refuse: false. */
  constructor(place: string, opts: { signal: AbortSignal; lstat?: typeof fsp.lstat }) {
    this.place = place;
    this.signal = opts.signal;
    // Called through the module object at the time of the call, so a spy on fsp.lstat sees it.
    this.lstat = opts.lstat ?? ((...args: Parameters<typeof fsp.lstat>) => fsp.lstat(...args)) as typeof fsp.lstat;
  }

  /** One lstat of one entry, once; only a missing entry (ENOENT) is 'missing', any other error is passed on. */
  private look(rel: string): Promise<LocalType> {
    const known = this.seen.get(rel);
    if (known !== undefined) return known;
    const target = placePath(this.place, rel);
    const looking = fileCall(async (): Promise<LocalType> => {
      try {
        return typeOf(await this.lstat(target));
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'missing';
        throw err;
      }
    }, this.signal, { refuse: false });
    this.seen.set(rel, looking);
    return looking;
  }

  /**
   * The way down to rel, from the place itself: the first entry that ends it (missing, a link, no folder) with its
   * relative path, or rel's own type when every entry above it is a folder.
   */
  private async walk(rel: string): Promise<{ at: string; type: LocalType }> {
    const way = wayTo(rel);
    for (const [index, step] of way.entries()) {
      const type = await this.look(step);
      if (index === way.length - 1 || type !== 'dir') return { at: step, type };
    }
    // wayTo gives at least the place itself.
    throw new Error('unreachable');
  }

  /**
   * Geht die vorhandenen Teile von rel (relativ zu place) von oben ab: eine Verknüpfung auf dem Weg oder an rel → 'link';
   * ein Nicht-Ordner auf dem Weg → 'type'; an rel selbst ein Ordner, wo der Stand keinen hat, oder umgekehrt → 'type'
   * (stateIsDir null: unbekannt, dann nur die Verknüpfungen); fehlt etwas, endet der Gang dort ohne Befund (null).
   * The place itself is part of the way. Where the state has no folder, only a file fits: a folder or anything else
   * (a device, a pipe) there is 'type'.
   */
  async check(rel: string, stateIsDir: boolean | null): Promise<SkipReason | null> {
    const { at, type } = await this.walk(rel);
    if (type === 'missing') return null;
    if (type === 'link') return 'link';
    if (at !== rel) return 'type';
    if (stateIsDir === null) return null;
    return (stateIsDir ? type === 'dir' : type === 'file') ? null : 'type';
  }

  /**
   * Was vor Ort an rel liegt (für den Gang und die Frage, ob die Art aus dem Stand gebraucht wird).
   * Walked as check walks, never through a link: with a link on the way 'link', with a file (or anything else that is
   * no folder) on the way its type. So 'missing' means nothing on the way stands in the restore's way, and check finds
   * nothing for rel then, whatever the state holds.
   */
  async typeAt(rel: string): Promise<LocalType> {
    return (await this.walk(rel)).type;
  }
}

/**
 * Der gewählte Pfad, unter dem rel liegt; bei chosen = [] (ganzer Ordner) der oberste Teil von rel ('/a/b/c' → '/a').
 * At folder boundaries; of chosen paths that hold one another the topmost. A rel under no chosen path: TypeError.
 */
export function chosenPathOf(rel: string, chosen: readonly string[]): string {
  if (chosen.length === 0) {
    const end = rel.indexOf('/', 1);
    return end === -1 ? rel : rel.slice(0, end);
  }
  let found: string | null = null;
  for (const c of chosen) {
    const holds = c === '/' || rel === c || rel.startsWith(`${c}/`);
    if (holds && (found === null || c.length < found.length)) found = c;
  }
  if (found === null) throw new TypeError('The path lies under no chosen path');
  return found;
}
