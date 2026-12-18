import type { AreaKind, ItemCopyView, OverviewPair, Schedule } from '../api-types.ts';
import { COPY_SIZE_WAIT_MS, uploadBytesPerSecond } from '../limits.ts';
import { copySource, rhythmMs } from '../runs/copy-plan.ts';
import type { CopySizes } from '../runs/copy-size.ts';
import type { Item } from '../store/items.ts';
import type { PairStore } from '../store/pairs.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { compareRunOrder, isInternetKind, isPathKind } from '../targets/kinds.ts';

// What the overview says of copies (Design 8, 9): where the state of a pair was copied from, and the data of the window
// „Wohin und wie lange" of a container or a VM.

/** What a target without a limit is taken to upload with, in Mbit/s (Design 9). */
const ASSUMED_MBIT = 10;

export interface CopyViewDeps {
  targets: Pick<TargetStore, 'get' | 'list' | 'chunkerPolynomial'>;
  pairs: Pick<PairStore, 'get' | 'copied'>;
  /** Etappe 9 (Design 5): the rhythm of `kind` in the target (kindPlan(…).schedule); null: damaged. */
  schedule(target: Target, kind: AreaKind): Schedule | null;
  sizes?: Pick<CopySizes, 'size'>;
}

/** Where the counting state of the pair came from; null after a direct backup or without a state. */
export function copiedFromOf(
  deps: CopyViewDeps, itemId: string, targetId: string,
): NonNullable<OverviewPair['copiedFrom']> | null {
  const copied = deps.pairs.copied(itemId, targetId);
  if (copied === null) return null;
  return { targetName: deps.targets.get(copied.targetId)?.name ?? null, stateAt: copied.stateAt };
}

/** CP43, CL10, CL12 (firstCopies nur angehakte Ziele über das Internet, ohne vollständigen Stand); Größe nur bei einer Quelle auf einem Pfad (CD30), gewartet COPY_SIZE_WAIT_MS. */
export async function itemCopyView(deps: CopyViewDeps, item: Item, now: Date): Promise<ItemCopyView> {
  void now;
  const stored = deps.targets.list();
  const source = copySource(item, stored);
  if (source === null) return { sourceTargetId: null, firstCopies: [], mismatched: [], rarerSource: [] };
  const others = stored.filter((target) => target.id !== source.id).sort(compareRunOrder);

  const sourceState = deps.pairs.get(item.id, source.id)?.lastSnapshotId ?? null;
  const firstTargets = others.filter((target) =>
    item.targetIds.includes(target.id) && isInternetKind(target.kind) && deps.pairs.get(item.id, target.id)?.firstComplete !== true);
  const wantsSize = firstTargets.length > 0;
  // One call serves every target: the size is that of the state in the source.
  const size = wantsSize && isPathKind(source.kind) && sourceState !== null && deps.sizes !== undefined
    ? await deps.sizes.size(source, sourceState, { waitMs: COPY_SIZE_WAIT_MS })
    : null;

  const firstCopies = firstTargets
    .map((target) => ({
      targetId: target.id,
      sizeBytes: size,
      seconds: size === null ? null : Math.ceil(size / uploadBytesPerSecond(target.uploadLimitMbit ?? ASSUMED_MBIT)),
    }));

  const sourcePolynomial = deps.targets.chunkerPolynomial(source.id);
  const mismatched = sourcePolynomial === null ? [] : others
    .filter((target) => {
      const polynomial = deps.targets.chunkerPolynomial(target.id);
      return polynomial !== null && polynomial !== sourcePolynomial;
    })
    .map((target) => target.id);

  // The rhythm of the entry's kind in the source and in each other target, never that of another kind.
  const sourceRhythm = rhythmMs(deps.schedule(source, item.kind));
  const rarerSource = others.filter((target) => rhythmMs(deps.schedule(target, item.kind)) < sourceRhythm).map((target) => target.id);

  return { sourceTargetId: source.id, firstCopies, mismatched, rarerSource };
}
