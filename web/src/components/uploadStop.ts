import type { OverviewItem, TargetKind, TargetView } from '@api';
import { useQuery } from '@tanstack/react-query';
import { getTargets } from '../api.ts';

/** The kinds of target reached over the internet (as the server's `isInternetKind`); local, usb and nas are in the house. */
const INTERNET_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);

export function isInternetKind(kind: TargetKind): boolean {
  return INTERNET_KINDS.has(kind);
}

/**
 * A container that is switched on, is not this app and is not gone, and whose source (the first target it is backed up
 * to) is known: only then can it stand for an upload. Whether the source lies over the internet says `uploadSource`.
 */
export function maybeStandsForUpload(item: OverviewItem): boolean {
  const container = item.container;
  return container !== undefined && item.enabled && !container.own && container.state !== 'gone' && (item.copy?.sourceTargetId ?? null) !== null;
}

/** The targets of the app, asked for only while `wanted`; the same query as the dialogs use. */
export function useTargetsIf(wanted: boolean): readonly TargetView[] | undefined {
  return useQuery({ queryKey: ['targets'], queryFn: getTargets, enabled: wanted, refetchOnWindowFocus: false }).data;
}

/** The source of the container when it is over the internet: the container then stands for the whole upload. */
export function uploadSource(item: OverviewItem, targets: readonly TargetView[] | undefined): TargetView | undefined {
  if (!maybeStandsForUpload(item) || targets === undefined) return undefined;
  const source = targets.find((target) => target.id === item.copy?.sourceTargetId);
  return source !== undefined && isInternetKind(source.kind) ? source : undefined;
}

/** Whether the app has a target in the house at all. */
export function hasHouseTarget(targets: readonly TargetView[]): boolean {
  return targets.some((target) => !isInternetKind(target.kind));
}
