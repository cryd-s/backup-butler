import type { EntriesResponse } from '../api-types.ts';
import type { DirListing } from '../restic/client.ts';
import { BROWSE_PAGE } from './caps.ts';

/**
 * One page of a folder of a state: BROWSE_PAGE entries from `offset` on, in restic's order (by name), `total` all
 * entries read (at most BROWSE_ENTRIES_MAX). An offset that is no whole number from 0 on: TypeError (the route checks
 * it first).
 */
export function entriesPage(listing: DirListing, rel: string, offset: number): EntriesResponse {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('entriesPage: offset must be a whole number from 0 on');
  return {
    path: rel,
    entries: listing.entries.slice(offset, offset + BROWSE_PAGE).map(({ name, type, size, mtime }) => ({ name, type, size, mtime })),
    total: listing.entries.length,
    truncated: listing.truncated,
  };
}
