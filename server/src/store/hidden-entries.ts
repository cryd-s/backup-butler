import type { SettingsStore } from './settings.ts';

// Ausgeblendete Container und VMs: switched-off entries the owner hid from the overview lists (they are not counted
// there). Remembered by the NAME of the container and the UUID of the VM, not by item id, because a switched-off
// container may have no row at all. Two settings keys, each a JSON array of strings.

/** The names of the hidden containers. */
export const DOCKER_HIDDEN_KEY = 'docker_hidden';
/** The UUIDs (lower case) of the hidden VMs. */
export const VMS_HIDDEN_KEY = 'vms_hidden';

type Kind = 'docker' | 'vms';
const KEY: Record<Kind, string> = { docker: DOCKER_HIDDEN_KEY, vms: VMS_HIDDEN_KEY };

/** The hidden names (or UUIDs), sorted; a missing or unreadable value is an empty list (never throws). */
export function readHidden(settings: Pick<SettingsStore, 'get'>, kind: Kind): string[] {
  try {
    const raw = settings.get(KEY[kind]);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((one) => typeof one === 'string')) return [];
    return [...new Set(parsed as string[])].sort();
  } catch {
    return [];
  }
}

/** Hides or shows one entry; names that the server no longer has (`known`) are dropped on every write. */
export function setHidden(
  settings: Pick<SettingsStore, 'get' | 'set'>, kind: Kind, ref: string, hidden: boolean, known: Iterable<string>,
): void {
  const valid = new Set(known);
  const next = new Set(readHidden(settings, kind));
  if (hidden) next.add(ref);
  else next.delete(ref);
  settings.set(KEY[kind], JSON.stringify([...next].filter((one) => valid.has(one)).sort()));
}

/** Takes the entries out of the list (switching on does that); writes nothing when none of them is in it. */
export function unhide(settings: Pick<SettingsStore, 'get' | 'set'>, kind: Kind, refs: Iterable<string>): void {
  const current = readHidden(settings, kind);
  const drop = new Set(refs);
  if (!current.some((one) => drop.has(one))) return;
  settings.set(KEY[kind], JSON.stringify(current.filter((one) => !drop.has(one))));
}
