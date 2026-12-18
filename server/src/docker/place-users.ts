import path from 'node:path';
import { isInside } from '../fs/paths.ts';
import type { StoppedUnit } from '../store/stopped-units.ts';
import { isOff } from './group-run.ts';
import type { ContainerSummary } from './types.ts';

// Which other containers use a place of a whole restore (ruling on the review of task 14, I3): the run (runs/
// restore-run.ts) and the check of the dialog (wholeCheck) ask the same question with the same rule, so that the run never
// lets through what the check refused, nor the other way round.

/** First folders below dataRoot that are devices of their own, not ways to the shares (as in docker/paths.ts). */
const NOT_A_WAY = new Set(['disks', 'remotes', 'addons']);

/** [way, ...rest] of a path below dataRoot, or null when it lies outside it or is dataRoot itself. */
function wayAndRest(dataRoot: string, p: string): { way: string; rest: string[] } | null {
  const rel = path.relative(path.resolve(dataRoot), path.resolve(p));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  const [way, ...rest] = rel.split(/[\\/]/);
  return { way: way!, rest };
}

/** A bind source that is `place` or lies inside it: by text, or by the rest below the first folder on any way to the share. */
function usesPlace(dataRoot: string, source: string, place: string): boolean {
  if (isInside(place, source)) return true;
  const s = wayAndRest(dataRoot, source);
  const p = wayAndRest(dataRoot, place);
  if (s === null || p === null || NOT_A_WAY.has(s.way) || NOT_A_WAY.has(p.way) || p.rest.length === 0) return false;
  return p.rest.length <= s.rest.length && p.rest.every((part, i) => s.rest[i] === part);
}

/**
 * „Lief vor dem Lauf" as the group layer counts it (group-run.ts, wasRunning), for `own.live` of containersAtPlaces:
 * running or restarting, or off with an entry on the crash list (by its container id, or by its entry or name).
 * `entries` null: the crash list could not be read; that counts as not live (the stricter guard). The run and the check
 * of the dialog both ask it, with Docker's summary of the container from the same look as the listing. Pure.
 */
export function wasLive(
  found: Pick<ContainerSummary, 'id' | 'name' | 'state'>, itemId: string,
  entries: readonly Pick<StoppedUnit, 'unitId' | 'itemId' | 'name'>[] | null,
): boolean {
  if (found.state === 'running' || found.state === 'restarting') return true;
  if (!isOff(found.state) || entries === null) return false;
  return entries.some((unit) => unit.unitId === found.id || unit.itemId === itemId || unit.name === found.name);
}

/**
 * The names of the containers in `listing` that use a place of the whole restore of `own`: a bind mount whose source is
 * a place or lies inside one. Compared by text, and by the rest below the first folder under `dataRoot` the way
 * `markedByWay` does it (one share has several ways on Unraid: user, user0, diskN, a pool; disks, remotes and addons are
 * no ways): `/mnt/cache/appdata/nextcloud/data` uses the place `/mnt/user/appdata/nextcloud`. A source that only holds
 * a place (a file manager with /mnt/user) does not count. Who counts:
 * - `own.name` itself: never;
 * - a container outside `own.group`: in any state, off too (its data inside the place would go back to the state, or be
 *   deleted without a copy, without a word);
 * - a member of `own.group`: only when `own` is not live (off without a crash-list entry, paused, or not listed; then the
 *   group is not stopped) and the member is running, restarting or paused. With `own` live the whole group is stopped;
 *   an off member is at rest.
 * `own.live` is „lief vor dem Lauf" as the group layer counts it; `own.group` the names of the planned group (it may hold
 * `own.name`). A bind given through a link is compared as Docker names it. Pure: no disk access. In the order of `listing`.
 */
export function containersAtPlaces(
  listing: readonly Pick<ContainerSummary, 'name' | 'state' | 'mounts'>[],
  places: readonly string[], dataRoot: string,
  own: { name: string; live: boolean; group: ReadonlySet<string> },
): string[] {
  return listing
    .filter((one) => {
      if (one.name === own.name) return false;
      if (!own.group.has(one.name)) return true;
      return !own.live && (one.state === 'running' || one.state === 'restarting' || one.state === 'paused');
    })
    .filter((one) => one.mounts.some((mount) => mount.type === 'bind' && places.some((place) => usesPlace(dataRoot, mount.source, place))))
    .map((one) => one.name);
}
