import type { TargetView } from '@api';

/** A share of a Mbit/s in bytes per second, as the server counts a limit. */
const BYTES_PER_MBIT = 125_000;

/** The speed a first copy is reckoned with when the target has no limit (CP45). */
const NO_LIMIT_MBIT = 10;

/** The order of the runs, as the server's `compareRunOrder`: in the house first, then by creation, then by id. */
export function compareRunOrder(a: TargetView, b: TargetView): number {
  const away = Number(a.takesUploadLimit) - Number(b.takesUploadLimit);
  if (away !== 0) return away;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** The ticked targets in the order of the runs; the first is the source (CP44). */
export function runOrderOf(ticked: readonly string[], targets: readonly TargetView[]): TargetView[] {
  return targets.filter((target) => ticked.includes(target.id)).sort(compareRunOrder);
}

/** The source of a container or VM for these ticks: the first target in the order of the runs; null when none is ticked. */
export function copySourceOf(ticked: readonly string[], targets: readonly TargetView[]): TargetView | null {
  return runOrderOf(ticked, targets)[0] ?? null;
}

/** How long a first copy of `sizeBytes` takes at the limit of the target (CP45); without a limit at 10 Mbit/s. */
export function firstCopySeconds(sizeBytes: number, uploadLimitMbit: number | null): number {
  return sizeBytes / ((uploadLimitMbit ?? NO_LIMIT_MBIT) * BYTES_PER_MBIT);
}
