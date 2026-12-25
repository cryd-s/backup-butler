import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FailureReason, RunStep, StepCode, StepLevel } from '../api-types.ts';
import { limitSignal, limitStruck, type Limits } from '../limits.ts';
import { ResticError, type RepoAccess, RestoreVerifyError, type ResticClient, type SnapshotInfo } from '../restic/client.ts';
import type { ItemStore } from '../store/items.ts';
import type { SettingsStore } from '../store/settings.ts';
import type { Target, TargetCheckRow } from '../store/targets.ts';
import { storeTrial, trialOf } from '../store/trials.ts';
import { clearCheckTmp } from './check.ts';

// Etappe 21: the trial restore. Once a month a few files of the newest states of a target are really restored into a
// temporary folder of the app, verified by restic against what was stored, measured, and removed again. The monthly
// check (check.ts) reads the stored data; this one goes the way back that a person would go. It never writes to a share,
// to a container or to a VM, and nothing at the target.

/** So many entries of a target take part, drawn anew each time. */
export const TRIAL_ENTRIES = 5;
export const TRIAL_FILES_PER_ENTRY = 4;
/** Larger files (the disk of a VM, a film) are passed over: they would only cost time and traffic. */
export const TRIAL_MAX_FILE_BYTES = 20_000_000;
/** All of a trial together. */
export const TRIAL_MAX_BYTES = 100_000_000;
/** So many entries of a state are looked at to draw from. */
export const TRIAL_LOOK_AT = 200_000;

/** `cancelled`: the run's signal ended it. `paused`: another job waits. `nothing`: no file there to try. */
export type TrialEnd = 'ok' | 'failed' | 'incomplete' | 'paused' | 'cancelled' | 'nothing';

export interface TrialDeps {
  restic: Pick<ResticClient, 'snapshots' | 'walkState' | 'restore'>;
  items: Pick<ItemStore, 'get'>;
  settings: Pick<SettingsStore, 'get' | 'set'>;
  access: (target: Target) => RepoAccess;
  limits: Limits;
  /** trialTmpDirOf(configDir): emptied before and after. */
  tmpDir: string;
  step: (level: StepLevel, code: StepCode, data: RunStep['data']) => void;
  /** As CheckDeps.checking: the signal that asks to make room. */
  checking?: (on: boolean) => AbortSignal | null;
  log?: (line: string) => void;
  /** 0 to below 1; tests give their own. */
  random?: () => number;
}

/** The folder below the data folder that a trial restores into. */
export function trialTmpDirOf(configDir: string): string {
  return path.join(configDir, 'cache', 'trial');
}

/**
 * The row checkRule judges a trial by: the same rules as for a check (which run, held back, first upload …), but the time
 * counts from the last trial, and a round of the check that is open does not make a trial due.
 */
export function trialRow(row: TargetCheckRow, settings: Pick<SettingsStore, 'get'>): TargetCheckRow {
  return { ...row, roundStartedAt: null, lastCompleteAt: trialOf(settings, row.targetId)?.at ?? null };
}

interface Drawn { path: string; size: number }

/** The newest state of each entry the app still has, by the tag of the entry. */
function newestStates(states: readonly SnapshotInfo[], items: Pick<ItemStore, 'get'>): { name: string; id: string }[] {
  const newest = new Map<string, SnapshotInfo>();
  for (const state of states) {
    const itemId = state.tags.find((tag) => tag.startsWith('item-'))?.slice('item-'.length);
    if (itemId === undefined) continue;
    const known = newest.get(itemId);
    if (known === undefined || Date.parse(state.time) > Date.parse(known.time)) newest.set(itemId, state);
  }
  return [...newest].flatMap(([itemId, state]) => {
    const item = items.get(itemId);
    return item === null ? [] : [{ name: item.name, id: state.id }];
  });
}

function shuffled<T>(list: readonly T[], random: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** A few files of a state, each equally likely among those looked at (reservoir); empty and large ones never. */
async function draw(deps: TrialDeps, repo: RepoAccess, id: string, random: () => number, signal: AbortSignal): Promise<Drawn[]> {
  const drawn: Drawn[] = [];
  let looked = 0;
  let fitting = 0;
  await deps.restic.walkState(repo, id, (node) => {
    looked += 1;
    // A name with a control character cannot be named to restic; other files stand in for it.
    // eslint-disable-next-line no-control-regex
    if (node.type === 'file' && node.size !== null && node.size > 0 && node.size <= TRIAL_MAX_FILE_BYTES && !/[\u0000-\u001f\u007f]/.test(node.path)) {
      fitting += 1;
      const one = { path: node.path, size: node.size };
      if (drawn.length < TRIAL_FILES_PER_ENTRY) drawn.push(one);
      else {
        const at = Math.floor(random() * fitting);
        if (at < TRIAL_FILES_PER_ENTRY) drawn[at] = one;
      }
    }
    return looked < TRIAL_LOOK_AT;
  }, signal);
  return drawn;
}

/** Restores the files and says whether each came back whole. A failure of the target or of restic itself is thrown. */
async function comesBack(deps: TrialDeps, target: Target, repo: RepoAccess, id: string, files: readonly Drawn[], signal: AbortSignal): Promise<boolean> {
  await clearCheckTmp(deps.tmpDir);
  let failed: string[];
  try {
    const outcome = await deps.restic.restore(repo, id, '/', files.map((file) => file.path), deps.tmpDir, 'never', {
      silenceMs: deps.limits.of('restoreSilence', target.kind), verifyMs: deps.limits.verifyMs,
    }, signal);
    failed = outcome.failed;
  } catch (err) {
    if (err instanceof RestoreVerifyError) return false;
    throw err;
  }
  for (const file of files) {
    // Only an error of the file itself counts: the owner of a folder above it is not what is tried here.
    if (failed.some((one) => one === file.path || one.endsWith(file.path))) return false;
    const stat = await fsp.lstat(path.join(deps.tmpDir, file.path)).catch(() => null);
    if (stat === null || !stat.isFile() || stat.size !== file.size) return false;
  }
  return true;
}

function reasonOf(err: unknown): { reason: FailureReason; limitMs: number | null } {
  if (!(err instanceof ResticError)) return { reason: 'other', limitMs: null };
  return { reason: err.kind === 'cancelled' || err.kind === 'upload_limit' ? 'other' : err.kind, limitMs: err.limitMs };
}

/**
 * Tries the way back from `target`: draws TRIAL_ENTRIES entries with files that fit, restores a few files of the newest
 * state of each and looks at them. What does not come back whole is tried a second time before it counts, as a finding
 * of the check is. One step names each entry that failed (trial_failed), or one tells the good end (trial_restored); both
 * are stored. Any other failure is trial_incomplete, nothing is stored, and the next fitting run tries again. Making
 * room for another job ends it without a word. What was restored is removed in every case. Never rejects.
 */
export async function trialRestore(deps: TrialDeps, target: Target, now: () => Date, signal: AbortSignal): Promise<TrialEnd> {
  const targetName = target.name;
  const random = deps.random ?? Math.random;
  const started = now();
  const room = deps.checking?.(true) ?? null;
  const within = room === null ? signal : AbortSignal.any([signal, room]);
  const ended = (): TrialEnd | null => (signal.aborted ? 'cancelled' : room?.aborted === true ? 'paused' : null);
  let limited: AbortSignal | null = null;
  try {
    const early = ended();
    if (early !== null) return early;
    const repo = deps.access(target);
    limited = limitSignal(deps.limits.of('countStates', target.kind), within);
    const states = await deps.restic.snapshots(repo, [], limited);
    const broken: string[] = [];
    let files = 0;
    let entries = 0;
    let bytes = 0;
    for (const { name, id } of shuffled(newestStates(states, deps.items), random)) {
      if (entries >= TRIAL_ENTRIES || bytes >= TRIAL_MAX_BYTES) break;
      limited = limitSignal(deps.limits.of('search', target.kind), within);
      const drawn: Drawn[] = [];
      for (const file of await draw(deps, repo, id, random, limited)) {
        if (bytes + file.size > TRIAL_MAX_BYTES) continue;
        bytes += file.size;
        drawn.push(file);
      }
      if (drawn.length === 0) continue;
      entries += 1;
      limited = null;
      if (await comesBack(deps, target, repo, id, drawn, within) || await comesBack(deps, target, repo, id, drawn, within)) files += drawn.length;
      else broken.push(name);
      const end = ended();
      if (end !== null) return end;
    }
    if (entries === 0) return 'nothing';
    const at = now();
    storeTrial(deps.settings, target.id, { at: at.toISOString(), ok: broken.length === 0, files, entries });
    for (const item of broken) deps.step('error', 'trial_failed', { targetName, item });
    if (broken.length > 0) return 'failed';
    const seconds = Math.max(1, Math.round((at.getTime() - started.getTime()) / 1000));
    deps.step('info', 'trial_restored', { targetName, files, entries, seconds });
    return 'ok';
  } catch (err) {
    const end = ended();
    if (end !== null) return end;
    try {
      deps.log?.(`Zurückspielen zur Probe aus „${targetName}“ nicht fertig: ${err instanceof Error ? err.name : typeof err}`);
      const struck = limited?.aborted === true ? limitStruck(limited) : null;
      const { reason, limitMs } = struck === null ? reasonOf(err) : { reason: 'timed_out' as const, limitMs: struck };
      deps.step('warning', 'trial_incomplete', {
        targetName, reason, ...(limitMs === null ? {} : { limitSeconds: Math.round(limitMs / 1000) }),
      });
    } catch {
      // The end tells it.
    }
    return 'incomplete';
  } finally {
    deps.checking?.(false);
    await fsp.rm(deps.tmpDir, { recursive: true, force: true }).catch((err: unknown) => {
      deps.log?.(`Ordner der Probe nicht geleert: ${err instanceof Error ? err.name : typeof err}`);
    });
  }
}
