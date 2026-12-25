import type { SettingsStore } from './settings.ts';

// Etappe 21: how the last trial restore of a target ended. A row of the settings, like the marks beside it (no new
// column: an older image must still open the database).

export interface TrialResult {
  at: string;
  ok: boolean;
  /** The files that came back right, and from how many entries files were taken. */
  files: number;
  entries: number;
}

/** The key of the last trial of target `targetId`. */
export function trialKey(targetId: string): string {
  return `trial:${targetId}`;
}

/** The last trial of the target; null when none came to an end, or the stored value cannot be read. */
export function trialOf(settings: Pick<SettingsStore, 'get'>, targetId: string): TrialResult | null {
  try {
    const stored = JSON.parse(settings.get(trialKey(targetId)) ?? 'null') as Partial<TrialResult> | null;
    if (stored === null || typeof stored.at !== 'string' || Number.isNaN(Date.parse(stored.at)) || typeof stored.ok !== 'boolean') return null;
    return { at: stored.at, ok: stored.ok, files: Number(stored.files) || 0, entries: Number(stored.entries) || 0 };
  } catch {
    return null;
  }
}

export function storeTrial(settings: Pick<SettingsStore, 'set'>, targetId: string, result: TrialResult): void {
  settings.set(trialKey(targetId), JSON.stringify(result));
}
