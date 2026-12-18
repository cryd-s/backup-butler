import type { OverviewItem, OverviewPair } from '@api';
import { formatAgo } from '../format.ts';
import { t } from '../strings.ts';
import { isCopyItem, pairReason, unfinished, worstPair } from './overviewParts.tsx';
import type { StateKind } from './StateIcon.tsx';

/** The groups of the overview, in the order they stand: „Bitte ansehen", „Läuft noch", „In Ordnung", „Ausgeschaltet". */
export type Group = 'attention' | 'running' | 'ok' | 'off';

export type ItemLook = {
  group: Group;
  icon: StateKind;
  say: string;
  sayClass: 'ov-when ov-when-error' | 'ov-when ov-when-warning' | 'ov-when ov-when-ok' | 'ov-when ov-when-run' | 'ov-never';
  /** The pair the words name. */
  pair: OverviewPair | null;
  /** The words say the time already: the meta leaves out „Letztes Backup …". */
  saysTime: boolean;
};

/** Folders only: neither a container nor a VM. */
const isFolder = (item: OverviewItem): boolean => item.container === undefined && item.vm === undefined;

/** A container whose start failed, or a VM whose start failed or whose restore broke off (the server's errors of an entry). */
function isMarked(item: OverviewItem): boolean {
  return item.container?.startFailedAt != null || item.vm?.restoreIncompleteAt != null || item.vm?.startFailedAt != null;
}

/** A switched-on container or VM that Docker or Unraid no longer has, or that is paused (the server's *_gone and *_paused). */
function isOdd(item: OverviewItem): boolean {
  const state = item.container?.state ?? item.vm?.state;
  return state === 'gone' || state === 'paused' || state === 'suspended';
}

/**
 * How an entry looks in its list (design A7 „Welche Gruppe", addendum N14): its group, shape and words. The first rule
 * that fits counts. `hasTargets`: a target is set up at all (else a folder without a ticked target is no news).
 */
export function itemState(item: OverviewItem, enabled: boolean, now: Date, hasTargets: boolean): ItemLook {
  const texts = t.overview;
  const ago = item.lastBackupAt === null ? null : formatAgo(item.lastBackupAt, now);
  /** An entry in trouble that its row explains under the name: the words stay the time of the last backup. */
  const marked = (icon: 'error' | 'warning'): ItemLook => ({
    group: 'attention',
    icon,
    say: ago ?? texts.notBackedUp,
    sayClass: icon === 'error' ? 'ov-when ov-when-error' : 'ov-when ov-when-warning',
    pair: null,
    saysTime: ago !== null,
  });
  if (!enabled) {
    // The server names a failed start and an interrupted restore whether the entry is on or not: a VM whose restore
    // broke off stays off, and is still in trouble.
    if (isMarked(item)) return marked('error');
    return ago === null
      ? { group: 'off', icon: 'off', say: texts.notBackedUp, sayClass: 'ov-never', pair: null, saysTime: false }
      : { group: 'off', icon: 'off', say: ago, sayClass: 'ov-never', pair: null, saysTime: true };
  }
  const worst = worstPair(item.pairs);
  if (worst?.state === 'failed') {
    return { group: 'attention', icon: 'error', say: pairReason(worst), sayClass: 'ov-when ov-when-error', pair: worst, saysTime: false };
  }
  const warning = (say: string, pair: OverviewPair | null, saysTime: boolean): ItemLook => ({
    group: 'attention', icon: 'warning', say, sayClass: 'ov-when ov-when-warning', pair, saysTime,
  });
  if (item.sourceMissing) return warning(texts.sourceMissing, null, false);
  if (worst !== null) {
    const look = warning(pairReason(worst), worst, false);
    // A failed start or a broken-off restore is an error of the entry: the words of the pair, the shape of the error.
    return isMarked(item) ? { ...look, icon: 'error', sayClass: 'ov-when ov-when-error' } : look;
  }
  if (isMarked(item)) return marked('error');
  if (isOdd(item)) return marked('warning');
  if (item.lastWarning === 'shrunk' && ago !== null) return warning(texts.shrunk(ago), null, true);
  // The server says no_target for every switched-on entry without a ticked target, of any kind.
  if (item.targetIds.length === 0 && hasTargets) {
    return warning(isFolder(item) ? texts.noTargetTickedItem : texts.noTargetTickedUnit, null, false);
  }
  const uploading = item.pairs.find(unfinished);
  if (uploading !== undefined) {
    const say = isCopyItem(item) ? t.copy.firstCopyMark(uploading.targetName) : texts.firstUploadMark(uploading.targetName);
    return { group: 'running', icon: 'run', say, sayClass: 'ov-when ov-when-run', pair: uploading, saysTime: false };
  }
  if (ago === null) {
    return { group: 'running', icon: 'run', say: texts.waitingFirst, sayClass: 'ov-when ov-when-run', pair: null, saysTime: false };
  }
  return { group: 'ok', icon: 'ok', say: ago, sayClass: 'ov-when ov-when-ok', pair: null, saysTime: true };
}

const ORDER: Group[] = ['attention', 'running', 'ok', 'off'];

/**
 * The entries in their groups: attention, running, ok, off; an empty group is left out. In „Bitte ansehen" the errors
 * come before the warnings; otherwise the order of the server stays.
 */
export function groupsOf(
  items: OverviewItem[],
  enabledOf: (item: OverviewItem) => boolean,
  now: Date,
  hasTargets: boolean,
): { group: Group; items: { item: OverviewItem; look: ItemLook }[] }[] {
  const looked = items.map((item) => ({ item, look: itemState(item, enabledOf(item), now, hasTargets) }));
  return ORDER.map((group) => {
    const inGroup = looked.filter((entry) => entry.look.group === group);
    const sorted =
      group === 'attention'
        ? [...inGroup.filter((entry) => entry.look.icon === 'error'), ...inGroup.filter((entry) => entry.look.icon !== 'error')]
        : inGroup;
    return { group, items: sorted };
  }).filter((entry) => entry.items.length > 0);
}
