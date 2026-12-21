import { createHash } from 'node:crypto';
import type {
  HaCopy, HaDestination, HaEntry, HaLevel, HaRun, HaStatus, Lang, Overview, OverviewPair, StatusReason,
} from '../api-types.ts';
import { HA_REASONS_MAX } from '../limits.ts';
import { notifyTextsFor } from '../notify/texts-lang.ts';

// What the app tells Home Assistant (Etappe 20): the overview, boiled down to what a dashboard shows. Pure: the few
// facts the overview does not hold come in as `facts`.

/** The facts the overview cannot know. `appId` is already the hash (see haAppId). */
export interface HaFacts {
  appId: string;
  version: string;
  server: string;
  language: Lang;
  now: Date;
  /** The last finished runs (see recent.ts); without, none are told. */
  recent?: HaRun[];
}

type Level = Exclude<HaLevel, 'off'>;

/** Worse comes first in the ranking. */
const RANK: Record<Level, number> = { ok: 0, waiting: 1, warning: 2, error: 3 };
const worse = (a: Level, b: Level): Level => (RANK[b] > RANK[a] ? b : a);

/**
 * Stable for the installation, but not the install id itself: that one never leaves the app. 32 hex characters are
 * plenty to tell two apps apart in Home Assistant.
 */
export function haAppId(installId: string): string {
  return createHash('sha256').update(`ha:${installId}`).digest('hex').slice(0, 32);
}

/** error and warning count; a note counts for nothing. */
function levelOfReason(reason: StatusReason): Level {
  return reason.level === 'error' ? 'error' : reason.level === 'warning' ? 'warning' : 'ok';
}

const itemIdOf = (reason: StatusReason): string | null => ('itemId' in reason ? reason.itemId : null);
const targetIdOf = (reason: StatusReason): string | null => ('targetId' in reason ? reason.targetId : null);

function levelOfState(state: OverviewPair['state']): Level {
  switch (state) {
    case 'ok': return 'ok';
    case 'waiting': case 'first_upload': case 'first_upload_paused': return 'waiting';
    case 'failed': return 'error';
    default: return 'warning';
  }
}

/** The newest of the given times (ISO strings of one format); null when there is none. */
function newest(times: (string | null)[]): string | null {
  const given = times.filter((time): time is string => time !== null);
  return given.length === 0 ? null : given.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

function earliest(times: (string | null)[]): string | null {
  const given = times.filter((time): time is string => time !== null);
  return given.length === 0 ? null : given.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
}

export function composeHaStatus(overview: Overview, facts: HaFacts): HaStatus {
  const allReasons = overview.status.reasons;
  // A note counts for nothing: it is not a reason to change any level.
  const reasons = allReasons.filter((reason) => reason.level !== 'note');
  const entries: HaEntry[] = [];
  for (const area of overview.areas) {
    for (const item of area.items) {
      // A switched-off container or VM the owner hid is not part of what Home Assistant shows.
      if (item.container?.hidden === true || item.vm?.hidden === true) continue;
      const copies: HaCopy[] = item.pairs.map((pair) => {
        // A reason naming this entry and this destination decides; without one, the pair's own state.
        const named = reasons.filter((reason) => itemIdOf(reason) === item.id && targetIdOf(reason) === pair.targetId);
        const level = named.length > 0 ? named.map(levelOfReason).reduce(worse, 'ok' as Level) : levelOfState(pair.state);
        return {
          destinationId: pair.targetId, destination: pair.targetName, state: pair.state, level,
          lastSuccessAt: pair.lastSuccessAt, nextDueAt: pair.nextDueAt,
        };
      });
      let level: HaLevel = 'off';
      if (item.enabled) {
        const own = reasons.filter((reason) => itemIdOf(reason) === item.id).map(levelOfReason);
        const all = [...copies.map((copy) => copy.level), ...own];
        level = all.length === 0 ? 'waiting' : all.reduce(worse, 'ok' as Level);
      }
      entries.push({
        id: item.id, kind: area.kind, name: item.name, enabled: item.enabled, level,
        sizeBytes: item.sizeBytes, lastBackupAt: item.lastBackupAt, copies,
      });
    }
  }

  const dueTimes = overview.areas.flatMap((area) => area.targets);
  const destinations: HaDestination[] = overview.targets.map((space) => {
    const ticking = overview.areas.flatMap((area) => area.items)
      .filter((item) => item.enabled)
      .flatMap((item) => item.pairs.filter((pair) => pair.targetId === space.id));
    const lastSuccessAt = newest(ticking.map((pair) => pair.lastSuccessAt));
    const named = reasons.filter((reason) => targetIdOf(reason) === space.id).map(levelOfReason);
    const worst = named.reduce(worse, 'ok' as Level);
    const level: Level = worst !== 'ok' ? worst : ticking.length > 0 && lastSuccessAt === null ? 'waiting' : 'ok';
    return {
      id: space.id, name: space.name, kind: space.kind, level,
      usedBytes: space.usedBytes, freeBytes: space.freeBytes, totalBytes: space.totalBytes,
      lastSuccessAt,
      nextDueAt: earliest(dueTimes.filter((target) => target.id === space.id).map((target) => target.nextDueAt)),
      entryCount: ticking.length,
    };
  });

  const texts = notifyTextsFor(facts.language);
  const running = overview.running;
  return {
    api: 1,
    app: { id: facts.appId, name: 'Backup Butler', version: facts.version, server: facts.server, language: facts.language },
    health: overview.status.health,
    reasons: allReasons.slice(0, HA_REASONS_MAX).map((reason) => ({ level: reason.level, text: texts.reason(reason, facts.now) })),
    lastBackupAt: overview.status.lastBackupAt,
    nextBackupAt: overview.status.nextBackupAt,
    nextBackupDestination: overview.status.nextBackupTarget,
    protectedBytes: overview.status.protectedBytes,
    // LiveRun.percent is 0 to 1; Home Assistant shows 0 to 100.
    running: running === null ? null : {
      entry: running.itemName, destination: running.targetName ?? null,
      percent: running.percent === null ? null : Math.round(running.percent * 100),
    },
    entries,
    destinations,
    recent: facts.recent ?? [],
  };
}
