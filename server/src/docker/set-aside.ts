import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { readDirents } from '../fs/dirents.ts';
import { isInside, markedFolder, PathError, resolveInside, SKIP_MARKER } from '../fs/paths.ts';
import { sharesRootOf, throughShareLink } from '../fs/share-link.ts';
import { LIMITS, limitSignal, type Limits } from '../limits.ts';
import type { ContainerStore, SetAsideRow } from '../store/containers.ts';
import type { ItemStore } from '../store/items.ts';
import { markedByWay } from './paths.ts';

// Deleting what the app set aside while restoring a whole container (Design 10 Schritt 6, P53). Only a `set_aside` row
// names what is deleted, never a path from the browser, and only what the app itself set aside: the name of the row's
// path must be `<last part of original_path>.alt-…` or `.unvollstaendig-…` in the same parent folder. Before the
// delete, and once more right before it in the background: below dataRoot, no link on the way (the real parent is the
// written one), no link at the place itself (`lstat`), not marked and no marked place inside; in the background, right
// before the delete, no marker file anywhere inside (walked without following a link). `fsp.rm` follows no link inside
// the folder: a link is removed as a link, never what it points to.

export type SetAsideDeleteError = 'not_found' | 'confirm_name' | 'not_allowed';

/** What `start` throws when it refuses; the message is the code, never a path. */
export class SetAsideDeleteRefused extends Error {
  readonly code: SetAsideDeleteError;

  constructor(code: SetAsideDeleteError) {
    super(code);
    this.name = 'SetAsideDeleteRefused';
    this.code = code;
  }
}

export interface SetAsideDeleterDeps {
  containers: Pick<ContainerStore, 'setAsideById' | 'removeSetAside'>;
  items: Pick<ItemStore, 'get'>;
  dataRoot: string;
  /** The places of the targets and the app's data folder. */
  marked: () => readonly string[];
  /** The row is named in the open journal of a whole restore: it is not there for showing and deleting. */
  inJournal: (id: string) => boolean;
  log: (line: string) => void;
  /** A delete has ended (deleted, gone already, or failed): the overview should be read again. */
  changed: () => void;
  /** The time limit of each check at the disk (`fileAccessMs`); LIMITS without it. */
  limits?: Pick<Limits, 'fileAccessMs'>;
}

const notAllowed = (): SetAsideDeleteRefused => new SetAsideDeleteRefused('not_allowed');

/** The name the owner types: the name of the entry, or for a row whose entry was removed the last part of original_path. */
function confirmNameOf(row: SetAsideRow, items: Pick<ItemStore, 'get'>): string {
  const item = row.itemId === null ? null : items.get(row.itemId);
  return item?.name ?? path.basename(row.originalPath);
}

/**
 * Without the disk: both paths absolute, clean and below dataRoot; the same parent folder; the name of the place is
 * `<last part of original_path>.alt-…` or `.unvollstaendig-…`; not in or around a marked place (on any way).
 * Returns the place to delete.
 */
function checkWithoutDisk(row: SetAsideRow, dataRoot: string, marked: readonly string[]): string {
  let place: string;
  let original: string;
  try {
    place = resolveInside(dataRoot, row.path);
    original = resolveInside(dataRoot, row.originalPath);
  } catch (err) {
    if (err instanceof PathError) throw notAllowed();
    throw err;
  }
  if (place !== row.path || original !== row.originalPath) throw notAllowed();
  if (path.relative(path.resolve(dataRoot), place) === '' || path.relative(path.resolve(dataRoot), original) === '') {
    throw notAllowed();
  }
  if (path.dirname(place) !== path.dirname(original)) throw notAllowed();
  const base = path.basename(original);
  const name = path.basename(place);
  const own = [`${base}.alt-`, `${base}.unvollstaendig-`].some((prefix) => name.length > prefix.length && name.startsWith(prefix));
  if (base === '' || !own) throw notAllowed();
  if (marked.some((m) => isInside(m, place) || isInside(place, m)) || markedByWay(dataRoot, place, marked)) {
    throw notAllowed();
  }
  return place;
}

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * At the disk, file calls one after another (one `fileCall` work): the real parent is the written one (no link on the
 * way), the place itself is a folder or a file and no link (`lstat`), and no marker file at it or above it. 'missing'
 * when the place, or a folder on the way to it, is not there.
 */
async function checkAtDisk(dataRoot: string, place: string): Promise<{ found: 'missing' } | { found: 'there'; real: string }> {
  const root = path.resolve(dataRoot);
  const parent = path.dirname(place);
  const realRoot = await fsp.realpath(root);
  let realParent: string;
  try {
    realParent = await fsp.realpath(parent);
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { found: 'missing' };
    if (code === 'ELOOP') throw notAllowed();
    throw err;
  }
  if (path.relative(realRoot, realParent) !== path.relative(root, parent)) {
    // Etappe 8 (Design 3.4): the one link allowed on the way is Unraid's share link at <dataRoot>/user/<name>; the place
    // is then checked, and deleted, at its real path on the pool.
    if ((await throughShareLink(sharesRootOf(root), root, parent)) !== realParent) throw notAllowed();
  }
  const real = path.join(realParent, path.basename(place));
  let info: Stats;
  try {
    info = await fsp.lstat(real);
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { found: 'missing' };
    throw err;
  }
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw notAllowed();
  // With no link on the way (or only the share link), the folders above it as written are the real ones; the real way
  // is looked at as well.
  if ((await markedFolder(dataRoot, place)) !== null || (await markedFolder(realRoot, real)) !== null) throw notAllowed();
  return { found: 'there', real };
}

/** Deletes set-aside folders one at a time per row, in the background; remembers which rows are being deleted. */
export class SetAsideDeleter {
  private readonly deps: SetAsideDeleterDeps;
  private readonly running = new Set<string>();
  private readonly limits: Pick<Limits, 'fileAccessMs'>;

  constructor(deps: SetAsideDeleterDeps) {
    this.deps = deps;
    this.limits = deps.limits ?? LIMITS;
  }

  /**
   * Checks up to the disk, then deletes in the background and resolves before the delete ends. Throws
   * SetAsideDeleteRefused: `not_found` (no row, or the row is in the open journal), `confirm_name` (nothing touched),
   * `not_allowed` (a check failed; nothing touched). A place that is not there: only the row goes, before it resolves.
   * A row that is being deleted already: resolves without doing anything more. Other errors (a file call that hangs:
   * TimeLimitError) are passed on.
   */
  async start(id: string, confirmName: string): Promise<void> {
    const row = this.deps.containers.setAsideById(id);
    if (row === null || this.deps.inJournal(id)) throw new SetAsideDeleteRefused('not_found');
    if (confirmName !== confirmNameOf(row, this.deps.items)) throw new SetAsideDeleteRefused('confirm_name');
    if (this.running.has(id)) return;
    this.running.add(id);
    let found: Awaited<ReturnType<typeof checkAtDisk>>;
    try {
      const place = checkWithoutDisk(row, this.deps.dataRoot, this.deps.marked());
      found = await fileCall(() => checkAtDisk(this.deps.dataRoot, place), limitSignal(this.limits.fileAccessMs));
    } catch (err) {
      this.running.delete(id);
      throw err;
    }
    if (found.found === 'missing') {
      try {
        this.deps.containers.removeSetAside(id);
        this.deps.log(`Zur Seite gelegt ${id}: nicht mehr da; Zeile entfernt`);
      } finally {
        this.running.delete(id);
        this.deps.changed();
      }
      return;
    }
    void this.remove(row, id);
  }

  /** True from the start of `start` until the delete has ended. */
  deleting(id: string): boolean {
    return this.running.has(id);
  }

  /**
   * The background part: every check once more, the walk for the marker file inside, then the delete, then the row.
   * Never throws.
   */
  private async remove(row: SetAsideRow, id: string): Promise<void> {
    try {
      const place = checkWithoutDisk(row, this.deps.dataRoot, this.deps.marked());
      const found = await fileCall(
        () => checkAtDisk(this.deps.dataRoot, place), limitSignal(this.limits.fileAccessMs), { refuse: false },
      );
      // A row that came into the journal of a whole restore meanwhile belongs to that run: neither the place nor the row
      // is touched.
      if (this.deps.inJournal(id)) {
        this.deps.log(`Zur Seite gelegt ${id}: gehört jetzt zu einem laufenden Zurückspielen; nicht gelöscht`);
        return;
      }
      if (found.found === 'missing') {
        this.deps.containers.removeSetAside(id);
        this.deps.log(`Zur Seite gelegt ${id}: nicht mehr da; Zeile entfernt`);
        return;
      }
      // At the real path the check looked at (behind a share link of Unraid: on the pool).
      const { real } = found;
      await this.refuseMarkerInside(real);
      // Inside fileCall, without a time limit: a large folder takes long without hanging, but a delete that a dead disk
      // holds counts as one hanging work (requests are refused only when HANGING_FILE_CALLS_MAX works hang).
      await fileCall(() => fsp.rm(real, { recursive: true }), undefined, { refuse: false });
      this.deps.containers.removeSetAside(id);
      this.deps.log(`Zur Seite gelegt ${id}: gelöscht`);
    } catch (err) {
      // Only the code: the message of a file error names the path.
      this.deps.log(`Zur Seite gelegt ${id}: nicht gelöscht (${codeOf(err) ?? (err instanceof Error ? err.name : typeof err)})`);
    } finally {
      this.running.delete(id);
      this.deps.changed();
    }
  }

  /**
   * Open point (3) of the final review, as refuseMarkerInside of the whole restore: below `place` no folder holds the
   * marker file (a target, the app's data folder, also one the app no longer knows by path). Walked without following a
   * link; each folder read within `fileAccessMs`, the whole walk without a limit (as the delete itself). Found:
   * `not_allowed`; any error is passed on. Either way nothing is deleted.
   */
  private async refuseMarkerInside(place: string): Promise<void> {
    if (!(await fileCall(() => fsp.lstat(place), limitSignal(this.limits.fileAccessMs), { refuse: false })).isDirectory()) return;
    const open = [place];
    while (open.length > 0) {
      const current = open.pop()!;
      const entries = await fileCall(
        () => readDirents(current), limitSignal(this.limits.fileAccessMs), { refuse: false },
      );
      for (const entry of entries) {
        if (entry.name === SKIP_MARKER) throw notAllowed();
        if (entry.isDirectory() && !entry.isSymbolicLink()) open.push(path.join(current, entry.name));
      }
    }
  }
}
