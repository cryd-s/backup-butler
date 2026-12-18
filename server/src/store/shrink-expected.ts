import type { SettingsStore } from './settings.ts';

// Etappe 16: the person has just left out more of an entry, so its next stored backup may well be much smaller. The
// mark lives in the settings (no new column: an older image must still open the database); the runner reads it once.

/** The key of the mark of entry `itemId`. */
export function shrinkExpectedKey(itemId: string): string {
  return `shrink-expected:${itemId}`;
}

/** Marks the entry when `after` holds an exclusion that `before` does not: the list grew by at least one. */
export function noteShrinkExpected(
  settings: Pick<SettingsStore, 'set'>, itemId: string, before: readonly string[], after: readonly string[],
): void {
  const known = new Set(before);
  if (after.some((one) => !known.has(one))) settings.set(shrinkExpectedKey(itemId), '1');
}
