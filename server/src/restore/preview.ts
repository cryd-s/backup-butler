import fsp from 'node:fs/promises';
import { fileCall } from '../fs/bounded.ts';
import type { EntryType, PreviewItem, RepoAccess, ResticClient } from '../restic/client.ts';
import { BROWSE_ENTRIES_MAX, PREVIEW_NAMES_MAX, PREVIEW_UPDATED_MAX, WALK_PARENTS_MAX } from './caps.ts';
import { chosenPathOf, PlaceWalker, type SkipReason } from './link-walk.ts';
import { joinTree, placePath } from './paths.ts';

// The preview of a restore to the old place (Spec 3.3, Q1, Q2): what restic would do with --overwrite=if-changed, and
// which chosen paths the restore must leave out because a link or a change between folder and file lies on their way
// here. Only reads, at the target and on the disk.

export interface PlacePreview {
  counts: { restored: number; updated: number; unchanged: number };
  /** Jede Datei in anderer Fassung mit Größe und Zeit vor Ort; null, wenn es mehr als PREVIEW_UPDATED_MAX sind. */
  updated: Map<string, { sizeHere: number; mtimeHere: string }> | null;
  /** Gewählte Pfade (bei paths [] die obersten Einträge), unter denen eine Verknüpfung oder ein Artwechsel liegt (Q2). */
  skipped: { path: string; why: SkipReason }[];
}

/** The folder above rel ('/a/b' → '/a', '/a' → '/'). */
function parentOf(rel: string): string {
  const cut = rel.lastIndexOf('/');
  return cut <= 0 ? '/' : rel.slice(0, cut);
}

/**
 * Finds the chosen paths an entry of the preview belongs to: the topmost chosen path it lies under (as chosenPathOf),
 * or, for a folder above chosen paths (restic names the folders on the way too), every chosen path below it, in the
 * order of chosen; none for anything else. With chosen [] the top part of rel. Linear in the depth of rel: its way is
 * walked once from the top against a set of the chosen paths, and the folders above them are known beforehand.
 */
function ownerFinder(chosen: readonly string[]): (rel: string) => readonly string[] {
  if (chosen.length === 0) return (rel) => [chosenPathOf(rel, chosen)];
  const picked = new Set(chosen);
  if (picked.has('/')) return () => ['/'];
  const below = new Map<string, string[]>();
  for (const one of chosen) {
    for (let cut = one.indexOf('/', 1); cut !== -1; cut = one.indexOf('/', cut + 1)) {
      const above = one.slice(0, cut);
      const list = below.get(above);
      if (list === undefined) below.set(above, [one]);
      else list.push(one);
    }
  }
  return (rel) => {
    for (let cut = rel.indexOf('/', 1); ; cut = rel.indexOf('/', cut + 1)) {
      const step = cut === -1 ? rel : rel.slice(0, cut);
      if (picked.has(step)) return [step];
      if (cut === -1) break;
    }
    return below.get(rel) ?? [];
  };
}

/**
 * The kind of each of `wanted` in the state: from `ls` of each parent folder (remembered), or, with more than
 * WALK_PARENTS_MAX parent folders or a listing that was cut off before an entry, from one walk over the whole state
 * that keeps only the wanted paths. A path neither finds is left out: its kind is unknown, and the caller takes its
 * chosen path out (what the app cannot prove, it does not do; restic's own word cannot tell an empty folder from a file).
 */
async function stateKinds(
  restic: Pick<ResticClient, 'listDir' | 'walkTree'>, repo: RepoAccess, stateId: string, treeRoot: string, wanted: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, EntryType>> {
  const kinds = new Map<string, EntryType>();
  if (wanted.size === 0) return kinds;
  const parents = new Set([...wanted].map(parentOf));
  let missing = parents.size > WALK_PARENTS_MAX;
  if (!missing) {
    for (const parent of parents) {
      const listing = await restic.listDir(repo, stateId, joinTree(treeRoot, parent), BROWSE_ENTRIES_MAX, signal);
      for (const entry of listing.entries) {
        const rel = parent === '/' ? `/${entry.name}` : `${parent}/${entry.name}`;
        if (wanted.has(rel)) kinds.set(rel, entry.type);
      }
    }
    missing = [...wanted].some((rel) => !kinds.has(rel));
  }
  if (missing) {
    kinds.clear();
    await restic.walkTree(repo, stateId, treeRoot, (entry) => {
      if (wanted.has(entry.path)) kinds.set(entry.path, entry.type);
      return kinds.size < wanted.size;
    }, signal);
  }
  return kinds;
}

/**
 * Vorschau am alten Platz mit Gang über die vorhandenen Wege. `chosen`: die Pfade der Anfrage ([] = ganzer Ordner).
 * In order: restic's preview (includes = chosen); for every entry it names, the way here (PlaceWalker); for entries
 * that are here, their kind in the state (stateKinds); then the counts and the files to replace, without anything under
 * a path taken out. For an entry that is here: a link or a special file of the state takes its chosen path out (for
 * keep and replace alike), a folder of the state is never counted as a file, and a file of the state that restic calls
 * `restored` counts as `updated` (C1, I4). Every file access goes through fileCall with `signal` (refuse: false, as the
 * walker's: the run uses it too). Throws whatever fails; nothing is written.
 */
export async function previewPlace(
  restic: Pick<ResticClient, 'restorePreview' | 'listDir' | 'walkTree'>, repo: RepoAccess,
  input: { stateId: string; treeRoot: string; chosen: string[]; place: string }, signal: AbortSignal,
  lstat?: typeof fsp.lstat,
): Promise<PlacePreview> {
  const { stateId, treeRoot, chosen, place } = input;
  const items: PreviewItem[] = [];
  await restic.restorePreview(repo, stateId, treeRoot, chosen, place, (item) => items.push(item), signal);

  const walker = new PlaceWalker(place, { signal, lstat });
  const skipped = new Map<string, SkipReason>();
  const ownersOf = ownerFinder(chosen);
  const takeOut = (rel: string, why: SkipReason): void => {
    for (const owner of ownersOf(rel)) if (!skipped.has(owner)) skipped.set(owner, why);
  };
  // Without a finding nothing is out: the common case costs no look at the chosen paths.
  const isOut = (rel: string): boolean => skipped.size > 0 && ownersOf(rel).every((owner) => skipped.has(owner));

  // The way of every entry: a link or a non-folder on it decides at once; an entry that is here needs its kind.
  const here: PreviewItem[] = [];
  for (const item of items) {
    if (isOut(item.path)) continue;
    const found = await walker.check(item.path, null);
    if (found !== null) takeOut(item.path, found);
    else if ((await walker.typeAt(item.path)) !== 'missing') here.push(item);
  }
  const waiting = here.filter((item) => !isOut(item.path));
  const kinds = await stateKinds(restic, repo, stateId, treeRoot, new Set(waiting.map((item) => item.path)), signal);
  /** The entries that are here and passed: a folder of the state with a folder here, or a file with a regular file. */
  const passed = new Map<string, 'dir' | 'file'>();
  for (const item of waiting) {
    if (isOut(item.path)) continue;
    const kind = kinds.get(item.path);
    // Here, but its kind in the state is not known: not proven safe. A link or a special file of the state (a device, a
    // pipe, a socket) is never written over something that is here: restic would remove what stands there first, and
    // calls it `restored` (C1).
    if (kind === undefined || kind === 'link' || kind === 'other') {
      takeOut(item.path, 'type');
      continue;
    }
    const found = await walker.check(item.path, kind === 'dir');
    if (found !== null) takeOut(item.path, found);
    else passed.set(item.path, kind);
  }

  const counts = { restored: 0, updated: 0, unchanged: 0 };
  let updated: PlacePreview['updated'] = new Map();
  const look = lstat ?? ((...args: Parameters<typeof fsp.lstat>) => fsp.lstat(...args)) as typeof fsp.lstat;
  for (const item of items) {
    if (item.isDir || isOut(item.path)) continue;
    const hereAs = passed.get(item.path);
    // A folder of the state that is a folder here is no file: not missing, not kept, not differing (I4).
    if (hereAs === 'dir') continue;
    // restic's `restored` never means „is not there" for a file that is here (a further name of a hard link, a file
    // restic could not read): it would be replaced, so it is listed as differing, and the run's comparison guards it (C1).
    const action = hereAs === 'file' && item.action === 'restored' ? 'updated' : item.action;
    counts[action]++;
    if (action !== 'updated' || updated === null) continue;
    if (updated.size >= PREVIEW_UPDATED_MAX) {
      updated = null;
      continue;
    }
    const file = placePath(place, item.path);
    const stats = await fileCall(() => look(file), signal, { refuse: false });
    updated.set(item.path, { sizeHere: stats.size, mtimeHere: stats.mtime.toISOString() });
  }
  return { counts, updated, skipped: [...skipped].map(([where, why]) => ({ path: where, why })) };
}

/**
 * Die Pfade für --include nach dem Gang: chosen ohne skipped; bei chosen [] und skipped leer: []; bei chosen [] und
 * skipped nicht leer: die obersten Einträge des Stands (listDir der Wurzel) ohne skipped. Leer heißt dann: nichts zu tun.
 * A chosen path that lies in a path taken out goes too: restoring it would go the same way.
 */
export async function includesAfter(
  chosen: string[], skipped: PlacePreview['skipped'], top: () => Promise<string[]>,
): Promise<string[] | 'nothing'> {
  if (chosen.length === 0 && skipped.length === 0) return [];
  const out = skipped.map((one) => one.path);
  const inOut = (rel: string): boolean => out.some((one) => one === '/' || rel === one || rel.startsWith(`${one}/`));
  const rest = (chosen.length === 0 ? await top() : chosen).filter((rel) => !inOut(rel));
  return rest.length === 0 ? 'nothing' : rest;
}

/**
 * Q1: null, wenn fresh nichts ersetzen würde, was stored nicht zeigte, und keine gezeigte Datei sich vor Ort geändert
 * hat (Größe oder Zeit); sonst die abweichenden Pfade (höchstens PREVIEW_NAMES_MAX). Verschwundene sind keine
 * Abweichung. F1: nicht null (alles gilt als geändert; die Liste darf leer sein), wenn fresh.updated === null oder
 * fresh.counts.updated > stored.size. Grundsatz: was die App nicht beweisen kann, ersetzt sie nicht.
 */
export function previewChanged(
  stored: ReadonlyMap<string, { sizeHere: number; mtimeHere: string }>, fresh: PlacePreview,
): string[] | null {
  if (fresh.updated === null) return [];
  const differing: string[] = [];
  let changed = fresh.counts.updated > stored.size;
  for (const [rel, here] of fresh.updated) {
    const shown = stored.get(rel);
    if (shown !== undefined && shown.sizeHere === here.sizeHere && shown.mtimeHere === here.mtimeHere) continue;
    changed = true;
    if (differing.length < PREVIEW_NAMES_MAX) differing.push(rel);
  }
  return changed ? differing : null;
}

