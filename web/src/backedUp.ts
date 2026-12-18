import type { OverviewItem } from '@api';

// The count of the head of the folders area, in one place: „3 von 3 gesichert".

/**
 * A folder counts as backed up when it has at least one success in an effective target (a pair it ticks now) and no
 * effective pair failed or is overdue (a USB-Platte that is missing counts as overdue). A first upload that is not complete counts for nothing against it, nor does a pair
 * that waits for its first backup; they are told in the status box and in the opened row.
 */
export function isBackedUp(item: OverviewItem): boolean {
  if (!item.pairs.some((pair) => pair.lastSuccessAt !== null)) return false;
  return !item.pairs.some((pair) => pair.state === 'failed' || pair.state === 'overdue' || pair.state === 'usb_missing');
}

/** The entries switched on that count as backed up: the first number of the area's count. */
export function backedUpCount(items: readonly OverviewItem[]): number {
  return items.filter((item) => item.enabled && isBackedUp(item)).length;
}
