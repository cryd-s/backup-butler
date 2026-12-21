import type { SettingsStore } from '../store/settings.ts';

/** The settings key of the containers the owner confirmed to be backed up without any path: a JSON array of item ids. */
export const NO_PATHS_OK_KEY = 'docker_no_paths_ok';

/** The confirmed item ids, sorted; a missing or unreadable value is an empty list (never throws). */
export function readNoPathsOk(settings: Pick<SettingsStore, 'get'>): string[] {
  try {
    const raw = settings.get(NO_PATHS_OK_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((one) => typeof one === 'string')) return [];
    return [...new Set(parsed as string[])].sort();
  } catch {
    return [];
  }
}

/** Confirms or takes back one item; ids that are no longer an item of the Docker area (`dockerItemIds`) are dropped. */
export function setNoPathsOk(
  settings: Pick<SettingsStore, 'get' | 'set'>, itemId: string, ok: boolean, dockerItemIds: Iterable<string>,
): void {
  const valid = new Set(dockerItemIds);
  const next = new Set(readNoPathsOk(settings));
  if (ok) next.add(itemId);
  else next.delete(itemId);
  settings.set(NO_PATHS_OK_KEY, JSON.stringify([...next].filter((id) => valid.has(id)).sort()));
}
