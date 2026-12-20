import type { SettingsStore } from './settings.ts';

// Beta, 20.12.2026: the subfolders of a folder changed since its last stored backup, so the size of that backup is
// no estimate for the next one („132 MB von 8 GB" with one of 24 subfolders ticked). The stored size stays, the guard
// against a shrunken backup compares with it; only what the pages are told as the folder's size is left out until a
// backup with the subfolders stored now has measured it. The mark lives in the settings like that of an expected
// shrink (no new column: an older image must still open the database).

/** The key of the mark of entry `itemId`. */
export function sizeOutdatedKey(itemId: string): string {
  return `size-outdated:${itemId}`;
}

/** The size of the entry's last backup still says how big its next one is. A mark that cannot be read counts as none. */
export function sizeStillFits(settings: Pick<SettingsStore, 'get'>, itemId: string): boolean {
  try {
    return settings.get(sizeOutdatedKey(itemId)) === null;
  } catch {
    return true;
  }
}
