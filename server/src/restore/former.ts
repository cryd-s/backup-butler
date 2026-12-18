import type { FormerFolder } from '../api-types.ts';
import type { KindTag } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import { formerName, newestFirst } from './former-name.ts';

// Pure (Q4, Regel 23): the folders the app no longer has, from the states of this server in one target; for the
// program for the PC (host null, F17) the folders of every server.

/** The id in item-<id>, as the routes take it (/^[A-Za-z0-9-]{1,64}$/). */
const ITEM_TAG = /^item-([A-Za-z0-9-]{1,64})$/;

/**
 * Gruppen nach item-<id> unter Ständen mit beiden Tags kind-folder und item-<id>, nur host === host (host null: Stände
 * jedes Rechners, das Programm; die App gibt hostName(serverName)), nur Kennungen, die appIds nicht hat;
 * name = formerName(Gruppe), path = paths[0] des neuesten; nach Name (de).
 * `kindTag`: kind-folder (default; the program for the PC lists nothing else) or kind-docker (removed containers).
 * A state with two item tags belongs to both groups, as a listing by either tag would show it. Under the same name the
 * id decides the order.
 */
export function formerFolders(
  states: readonly SnapshotInfo[], appIds: ReadonlySet<string>, host: string | null, kindTag: KindTag = 'kind-folder',
): FormerFolder[] {
  const groups = new Map<string, SnapshotInfo[]>();
  for (const state of states) {
    if ((host !== null && state.host !== host) || !state.tags.includes(kindTag)) continue;
    for (const tag of new Set(state.tags)) {
      const itemId = ITEM_TAG.exec(tag)?.[1];
      if (itemId === undefined || appIds.has(itemId)) continue;
      const group = groups.get(itemId);
      if (group === undefined) groups.set(itemId, [state]);
      else group.push(state);
    }
  }
  const folders: FormerFolder[] = [];
  for (const [itemId, group] of groups) {
    const newest = [...group].sort(newestFirst)[0]!;
    folders.push({ itemId, name: formerName(group) ?? '', path: newest.paths[0] ?? '', states: group.length });
  }
  return folders.sort((a, b) => a.name.localeCompare(b.name, 'de') || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
}
