import type { FailureReason } from '../api-types.ts';
import { APP_SETTINGS_KEEP, CONNECT_DOCUMENT_MAX_BYTES, limitSignal, type Limits } from '../limits.ts';
import { AppSettingsTooLargeError, ResticError, type RepoAccess, type ResticClient } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import { ensureInstallId } from '../store/app-identity.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { resticDetail } from '../targets/kinds.ts';
import type { AppSettingsDocumentSource, AppSettingsOutcome, AppSettingsSaver } from './types.ts';

// Stage 7, task 6: the app's settings into a target at the end of a run (Design 2.3), and two servers that write into
// the same target (Design 2.7). The document exists only in memory and goes to restic only over stdin; no word of it
// and no word restic says about a target over the internet reaches the log.

type Log = (line: string) => void;

export interface AppSettingsSaverDeps {
  restic: Pick<ResticClient, 'saveAppSettings' | 'appSettingsStates' | 'readAppSettings' | 'forgetAppSettings'>;
  targets: TargetStore;
  settings: SettingsStore;
  access: (target: Target) => RepoAccess;
  limits: Limits;
  document: AppSettingsDocumentSource;
  statesHost: () => string;
  log?: Log;
}

/** What the saver reads of a state of the settings: who wrote it, whom it names as taken over, and when (Design 2.7). */
interface StateFacts { installId: string; takenOverFrom: string | null; savedAt: string }

/** What this saver knows of one target's states, in memory only (Design 2.7, PD8: a state is read once). */
interface Seen {
  /**
   * The states of the list at the end of the last walk, those of the list at a save after „Hier weiter sichern" and
   * the ones this process wrote: known, never decided on again. Every other state of the list is new.
   */
  listed: Set<string>;
  /** By the id of a state: what it said; null: no document of this app (unreadable). */
  facts: Map<string, StateFacts | null>;
}

/**
 * I1 of the review: the most states one save reads (dump) of those new since the last walk, newest first in the list.
 * In the steady state a save finds only the states another server wrote since, one or two; after a restart every
 * state is new, and these few are read, the rest counts as seen unread. Too few: a take-over that sorts below this many
 * states at the first save after a restart is seen one save of the other server later (every state it writes names
 * the same installation). Too many: more reading of the target at that one save, each within the limit appSettings.
 */
export const APP_SETTINGS_READS = 5;

/** The most text of restic for a target on a path that one line of the log keeps. */
const DETAIL_MAX = 500;

/**
 * The installation, the name of a take-over and the time of a document: its own small reading, not the full parse
 * of a connect (the plan). Anything else, or a document that is no JSON, is null.
 */
function factsOf(text: string): StateFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { format, installId, takenOverFrom, savedAt } = parsed as Record<string, unknown>;
  if (format !== 'unraid-backup-einstellungen') return null;
  if (typeof installId !== 'string' || installId === '') return null;
  if (takenOverFrom !== null && (typeof takenOverFrom !== 'string' || takenOverFrom === '')) return null;
  if (typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) return null;
  return { installId, takenOverFrom, savedAt };
}

/** `a` after `b`, compared as times; no `b`: always. */
function isAfter(a: string, b: string | null): boolean {
  return b === null || Date.parse(a) > Date.parse(b);
}

/** As the run names the reason of a failure of restic (runner.ts reasonOf): a cancel is `other`, so is Google's daily limit elsewhere. */
function reasonOf(kind: ResticError['kind'], targetKind: Target['kind']): FailureReason {
  if (kind === 'cancelled') return 'other';
  if (kind === 'upload_limit' && targetKind !== 'gdrive') return 'other';
  return kind;
}

function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

/**
 * The saver the run calls at the end of a target (Design 2.3). It never throws: every failure is an outcome `failed`
 * with its reason, counted in app_settings_failures unless the run itself was cancelled or stopped.
 */
export function createAppSettingsSaver(deps: AppSettingsSaverDeps): AppSettingsSaver {
  const seen = new Map<string, Seen>();

  function log(line: string): void {
    try {
      deps.log?.(line.replace(/\s+/g, ' '));
    } catch {
      // A failing log must not fail the save.
    }
  }

  function seenOf(targetId: string): Seen {
    let known = seen.get(targetId);
    if (known === undefined) {
      known = { listed: new Set(), facts: new Map() };
      seen.set(targetId, known);
    }
    return known;
  }

  /** The list counts as seen now; only the states still there are kept in memory. */
  function remember(known: Seen, states: SnapshotInfo[]): void {
    known.listed = new Set(states.map((state) => state.id));
    for (const id of known.facts.keys()) if (!known.listed.has(id)) known.facts.delete(id);
  }

  /**
   * I1 of the review: the newest state of each other installation among the states new since the last walk, wherever
   * they stand in the list (it is sorted by the clock of each writer, and two servers' clocks can differ). Each state
   * is read (dump) at most once by this process; at most APP_SETTINGS_READS are read per save; unreadable ones are
   * nobody's. Which of two states of one installation is newer, its savedAt says, never the list.
   */
  async function newForeign(
    target: Target, states: SnapshotInfo[], repo: RepoAccess, mine: string, ms: number, signal: AbortSignal,
  ): Promise<StateFacts[]> {
    const known = seenOf(target.id);
    const newest = new Map<string, StateFacts>();
    let reads = 0;
    for (const state of states) {
      if (known.listed.has(state.id)) continue;
      let facts = known.facts.get(state.id);
      if (facts === undefined) {
        if (reads >= APP_SETTINGS_READS) continue;
        reads += 1;
        // A read that fails throws before the list counts as seen: the next save reads the rest and decides on all
        // that are new, the ones read here too (they stay in memory, so they are not read again).
        facts = await readFacts(repo, state.id, ms, signal);
        known.facts.set(state.id, facts);
      }
      if (facts === null || facts.installId === mine) continue;
      const before = newest.get(facts.installId);
      if (before === undefined || isAfter(facts.savedAt, before.savedAt)) newest.set(facts.installId, facts);
    }
    // The walk has ended: what the list held is seen now, read or not.
    remember(known, states);
    return [...newest.values()];
  }

  /** Of `found`, those `test` takes, the one with the latest savedAt; null for none. */
  function latest(found: StateFacts[], test: (facts: StateFacts) => boolean): StateFacts | null {
    let best: StateFacts | null = null;
    for (const facts of found) if (test(facts) && (best === null || isAfter(facts.savedAt, best.savedAt))) best = facts;
    return best;
  }

  async function readFacts(repo: RepoAccess, id: string, ms: number, signal: AbortSignal): Promise<StateFacts | null> {
    try {
      return factsOf(await deps.restic.readAppSettings(repo, id, { maxBytes: CONNECT_DOCUMENT_MAX_BYTES, silenceMs: ms, signal }));
    } catch (err) {
      // Too large for a document of this app: nobody's. Any other failure (the target, the limit) fails the save.
      if (err instanceof AppSettingsTooLargeError) return null;
      throw err;
    }
  }

  /** Records a failure; a cancel or a stop of the run (its own signal) is told but not counted. */
  function failed(target: Target, err: unknown, at: string, signal: AbortSignal): AppSettingsOutcome {
    const restic = err instanceof ResticError ? err : null;
    const reason: FailureReason = restic === null ? 'other' : reasonOf(restic.kind, target.kind);
    const limitMs = restic?.limitMs ?? null;
    if (signal.aborted) {
      log(`Einstellungen nicht ins Ziel ${target.id} gesichert: der Lauf wurde beendet`);
      return { kind: 'failed', reason: 'other', limitMs: null };
    }
    try {
      deps.targets.appSettingsFailed(target.id, at);
    } catch (storeErr) {
      log(`Einstellungen: Fehlschlag für Ziel ${target.id} nicht gezählt: ${nameOf(storeErr)}`);
    }
    // Over the internet only the code: restic's words can quote an address or an access (resticDetail).
    const detail = restic === null ? null : resticDetail(target.kind, restic.detail);
    log(
      `Einstellungen nicht ins Ziel ${target.id} gesichert: ${reason}`
      + (restic === null ? ` (${nameOf(err)})` : '')
      + (detail === null || detail === '' ? '' : `: ${detail.slice(-DETAIL_MAX)}`),
    );
    return { kind: 'failed', reason, limitMs };
  }

  async function save(given: Target, now: Date, signal: AbortSignal): Promise<AppSettingsOutcome> {
    const at = now.toISOString();
    let target: Target = given;
    try {
      // What „Hier weiter sichern" changed since the run began counts (Design 2.9: from the next save on).
      const stored = deps.targets.get(given.id);
      if (stored === null) {
        log(`Einstellungen: Ziel ${given.id} gibt es nicht mehr`);
        return { kind: 'failed', reason: 'other', limitMs: null };
      }
      target = stored;
      if (target.takenOverAt !== null) return { kind: 'taken_over', at: target.takenOverAt };

      // One limit for the whole work (Design 2.3); every call gets it.
      const ms = deps.limits.of('appSettings', target.kind);
      const work = limitSignal(ms, signal);
      const mine = ensureInstallId(deps.settings);
      const repo = deps.access(target);
      const known = seenOf(target.id);

      const states = await deps.restic.appSettingsStates(repo, work);
      if (!target.takeBackPending) {
        const others = await newForeign(target, states, repo, mine, ms, work);
        // Taken over: the newest state of another installation names this one, after this server took it (Design 2.7).
        const by = latest(others, (other) => other.takenOverFrom === mine && isAfter(other.savedAt, target.takenFromAt));
        if (by !== null) {
          deps.targets.takenOver(target.id, by.savedAt, by.installId);
          log(`Einstellungen: Ziel ${target.id} wurde von einer anderen Installation übernommen`);
          return { kind: 'taken_over', at: by.savedAt };
        }
        // Another server still writes: the one this server took the target from, after it did.
        const writer = latest(others, (other) => other.installId === target.takenFrom && isAfter(other.savedAt, target.takenFromAt));
        if (target.takenFrom !== null && writer !== null) deps.targets.otherWriter(target.id, writer.savedAt);
      } else {
        // After „Hier weiter sichern" the first save writes without the check above (Design 2.7). What stands in the
        // list now was written before this state: it counts as seen, whatever its savedAt says (I1, two clocks).
        remember(known, states);
      }

      const document = { ...deps.document.build(target.id, now), installId: mine, savedAt: at, takenOverFrom: target.takenFrom };
      const { snapshotId } = await deps.restic.saveAppSettings(repo, { content: JSON.stringify(document), host: deps.statesHost() }, work);
      // Written by this process: never read, never decided on.
      known.facts.set(snapshotId, { installId: mine, takenOverFrom: target.takenFrom, savedAt: at });
      known.listed.add(snapshotId);
      deps.targets.appSettingsSaved(target.id, at);
      if (target.takeBackPending) deps.targets.takenBack(target.id, at);
      deps.targets.addExpectedStates(target.id, 1);

      let removed = 0;
      try {
        ({ removed } = await deps.restic.forgetAppSettings(repo, APP_SETTINGS_KEEP, work));
        deps.targets.addExpectedStates(target.id, -removed);
      } catch (err) {
        // The settings are saved; the next save removes what is too much. A forget that ended early may have removed
        // states already: no count is claimed (as the run does for an entry).
        const detail = err instanceof ResticError ? `${err.kind}` : nameOf(err);
        log(`Einstellungen im Ziel ${target.id} gesichert, ältere nicht ausgedünnt: ${detail}`);
      }
      return { kind: 'saved', savedAt: at, removed };
    } catch (err) {
      return failed(target, err, at, signal);
    }
  }

  return { save };
}
