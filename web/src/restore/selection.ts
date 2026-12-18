import type { EntryView } from '@api';

// What the owner ticked in a state: entries of any folder of it, from the listing or from the search, by their path
// relative to the folder ('/Verträge/Mietvertrag.pdf'). Nothing here asks the server.

export interface Picked { path: string; type: EntryView['type'] }

/** The most paths one restore takes (server: RESTORE_PATHS_MAX). */
export const PATHS_MAX = 1000;

/** The entry added, or taken away when it is ticked already (by its path). */
export function togglePicked(picked: Picked[], entry: Picked): Picked[] {
  return picked.some((one) => one.path === entry.path)
    ? picked.filter((one) => one.path !== entry.path)
    : [...picked, entry];
}

/** Whether the path lies directly in the folder of the state ('/a', not '/a/b'). */
export function inTop(path: string): boolean {
  return path.lastIndexOf('/') === 0;
}

/**
 * The paths a restore sends. Everything at the top of the folder ticked (all `total` entries, not only the page loaded;
 * `inTop` counts only ticks that are among the top entries listed) → [] (the whole folder); never when the listing of
 * the top was cut off (`truncated`). Otherwise every ticked path, ordered by its code units, so that the same ticks
 * always send the same list. Nothing ticked is null: [] would be the whole folder to the server.
 */
export function pathsToSend(picked: Picked[], top: { total: number; truncated: boolean; inTop: number }): string[] | null {
  if (picked.length === 0) return null;
  if (!top.truncated && top.total > 0 && top.inTop >= top.total) return [];
  return picked.map((one) => one.path).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Exactly one file or one folder. */
export function canDownload(picked: Picked[]): boolean {
  return picked.length === 1 && (picked[0]!.type === 'file' || picked[0]!.type === 'dir');
}

/** A path of the state as the page shows it: relative to the folder, without the leading '/' ('Verträge/Mietvertrag.pdf'). */
export function shownPath(path: string): string {
  return path.startsWith('/') && path.length > 1 ? path.slice(1) : path;
}

/**
 * Whether the server takes the name in a path of its own: well formed and without a control character (relPathOf).
 * Such an entry comes back only with the folder above it.
 */
export function pickable(name: string): boolean {
  return name.isWellFormed() && !/\p{Cc}/u.test(name);
}
