import type { TargetKind } from '../api-types.ts';
import type { Target } from '../store/targets.ts';

/** The kinds of target reached over the internet; local, usb and nas are in the house. */
export const INTERNET_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);

/** The kinds that sign in at the provider in the browser. */
export const SIGNIN_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['onedrive', 'gdrive']);

/** The kinds whose location is a path ('<kind>:<id>' for all others). */
const PATH_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(['local', 'usb']);

export function isInternetKind(kind: TargetKind): boolean {
  return INTERNET_KINDS.has(kind);
}

export function isSignInKind(kind: TargetKind): boolean {
  return SIGNIN_KINDS.has(kind);
}

/** local, usb: location is a path. */
export function isPathKind(kind: TargetKind): boolean {
  return PATH_KINDS.has(kind);
}

/**
 * What restic (or the rclone it starts) printed about a failure, as a step may
 * keep it: only for a target on a path. For any other target its words can
 * quote an address or a configuration, so a step carries only the code and
 * its data.
 */
export function resticDetail(kind: TargetKind, detail: string): string | null {
  return isPathKind(kind) ? detail : null;
}

/** Der Text von restic für einen Schritt eines Aufrufs mit zwei Zielen: nur, wenn beide Pfade sind (isPathKind); sonst null. */
export function resticDetailOfTwo(a: TargetKind, b: TargetKind, detail: string): string | null {
  return isPathKind(a) && isPathKind(b) ? detail : null;
}

type Ordered = Pick<Target, 'kind' | 'createdAt' | 'id'>;

/** Im Haus zuerst, dann über das Internet; unter gleichen createdAt aufsteigend, dann id. */
export function compareRunOrder(a: Ordered, b: Ordered): number {
  const away = Number(isInternetKind(a.kind)) - Number(isInternetKind(b.kind));
  if (away !== 0) return away;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}
