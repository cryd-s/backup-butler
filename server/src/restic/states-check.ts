import { formerName, newestFirst } from '../restore/former-name.ts';
import type { SnapshotInfo } from './parse.ts';

// Pure (F-m5): the one rule by which forgetStates and the check before deleting decide that states may go.

export type StatesCheck =
  /** checked: the states of the ids, in their order; remaining: the other states of this host, newest first. */
  | { ok: true; checked: SnapshotInfo[]; remaining: SnapshotInfo[] }
  | { ok: false; rule: 'missing' | 'tags' | 'host' | 'name'; id: string };

const NAME_TAG = 'name-';

/** Exactly the two tags once each and at most one name-… beside them: what the runner writes, nothing more (F-m4). */
function tagsFit(stateTags: readonly string[], tags: readonly [string, string]): boolean {
  const [kind, item] = tags;
  const others = stateTags.filter((tag) => tag !== kind && tag !== item);
  return stateTags.filter((tag) => tag === kind).length === 1
    && stateTags.filter((tag) => tag === item).length === 1
    && others.length <= 1
    && others.every((tag) => tag.startsWith(NAME_TAG));
}

function carriesBoth(state: SnapshotInfo, tags: readonly [string, string]): boolean {
  return state.tags.includes(tags[0]) && state.tags.includes(tags[1]);
}

/**
 * Per id in order, the first refusal wins: the state is there (missing); its tags are exactly the kind tag
 * (kind-folder or kind-docker, as given in `tags`), item-<id>
 * and at most one name-… (tags); its host is expect.host (host); with expect.name, formerName of the states of this
 * host with both tags is equal to it in NFC (name). remaining counts only the states of this host with both tags.
 */
export function statesCheck(
  states: readonly SnapshotInfo[],
  tags: readonly [string, string],
  ids: readonly string[],
  expect: { host: string; name?: string },
): StatesCheck {
  const ours = states.filter((state) => state.host === expect.host && carriesBoth(state, tags));
  const name = expect.name === undefined ? null : (formerName(ours) ?? '').normalize('NFC');
  const checked: SnapshotInfo[] = [];
  for (const id of ids) {
    const state = states.find((one) => one.id === id);
    if (state === undefined) return { ok: false, rule: 'missing', id };
    if (!tagsFit(state.tags, tags)) return { ok: false, rule: 'tags', id };
    if (state.host !== expect.host) return { ok: false, rule: 'host', id };
    if (name !== null && name !== expect.name!.normalize('NFC')) return { ok: false, rule: 'name', id };
    checked.push(state);
  }
  const remaining = ours.filter((state) => !ids.includes(state.id)).sort(newestFirst);
  return { ok: true, checked, remaining };
}
