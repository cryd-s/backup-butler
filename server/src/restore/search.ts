import type { SearchMatch, SearchResponse } from '../api-types.ts';
import type { RepoAccess, ResticClient, TreeEntry } from '../restic/client.ts';
import { SEARCH_HITS_MAX, SEARCH_MIN_CHARS, SEARCH_QUERY_MAX } from './caps.ts';

// Searching a state (Spec 3.3, Suchen): `ls --recursive` line by line, the names compared in Node. Memory stays
// constant: at most SEARCH_HITS_MAX hits are kept, then restic is ended.

/** A name as the search compares it: NFC and lower case (German rules). */
function folded(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('de');
}

/**
 * NFC, toLocaleLowerCase('de'), getrimmt; null unter SEARCH_MIN_CHARS Codepoints oder über SEARCH_QUERY_MAX oder mit
 * \p{Cc}. Also null for anything but a well-formed string.
 */
export function normalizeQuery(q: unknown): string | null {
  if (typeof q !== 'string' || !q.isWellFormed() || /\p{Cc}/u.test(q)) return null;
  const query = folded(q).trim();
  const length = [...query].length;
  return length < SEARCH_MIN_CHARS || length > SEARCH_QUERY_MAX ? null : query;
}

/**
 * Every entry below `treeRoot` of the state whose name holds `query` (normalized by normalizeQuery), in restic's
 * order. At the hit after SEARCH_HITS_MAX the walk ends (onEntry answers false): `truncated: true`. Exactly
 * SEARCH_HITS_MAX hits are not truncated.
 */
export async function searchState(
  restic: Pick<ResticClient, 'walkTree'>, repo: RepoAccess, stateId: string, treeRoot: string, query: string, signal: AbortSignal,
): Promise<SearchResponse> {
  const hits = searchHits(query);
  await restic.walkTree(repo, stateId, treeRoot, (entry) => hits.take(entry), signal);
  return hits.answer();
}

/**
 * The hits of a search as searchState gathers them, for any walk in restic's order (also the index of states, Etappe
 * 13, B6): `take` answers false at the hit after SEARCH_HITS_MAX, which makes the answer `truncated`.
 */
export function searchHits(query: string): { take(entry: TreeEntry): boolean; answer(): SearchResponse } {
  const matches: SearchMatch[] = [];
  let truncated = false;
  return {
    take: (entry) => {
      if (!folded(entry.name).includes(query)) return true;
      if (matches.length >= SEARCH_HITS_MAX) {
        truncated = true;
        return false;
      }
      matches.push({ path: entry.path, type: entry.type, size: entry.size, mtime: entry.mtime });
      return true;
    },
    answer: () => ({ matches, truncated }),
  };
}
