import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind, Retention, Schedule } from '../api-types.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { AreaStore } from './areas.ts';
import { TargetStore, storedSchedule } from './targets.ts';

// Tests only (left out of the build): the area as schema 4 kept it (one schedule, one target list and one retention for
// the whole area), over the stores of schema 5. Production code has no such form: the targets and the folders hold their
// own values, and nothing writes one over the other.

/** The shape of an area before schema 5. */
export interface Area {
  kind: AreaKind;
  /** Stored text that is no JSON comes back as that text, which scheduleOf refuses. */
  schedule: Schedule;
  targetIds: string[];
  retention: Retention;
  /** When the area is next due; null when no run is planned. */
  nextDueAt: string | null;
  /** When the schedule last queued a run of the area. */
  lastScheduledAt: string | null;
}

const MANUAL: Schedule = { kind: 'manual' };
/** The same numbers as the defaults of the target's columns. */
const RETENTION: Retention = { daily: 7, weekly: 4, monthly: 12 };

export class LegacyAreaStore extends AreaStore {
  private readonly legacyDb: DatabaseSync;
  private readonly legacyTargets: TargetStore;

  constructor(db: DatabaseSync) {
    super(db);
    this.legacyDb = db;
    this.legacyTargets = new TargetStore(db);
  }

  /**
   * The folders: the overall schedule (none
   * stored: manual), the default targets, retention and due time of the first
   * of them (none: 7/4/12, nothing due). Docker and VMs have no schedule of
   * their own in schema 5: manual, 7/4/12, nothing due.
   */
  get(kind: AreaKind): Area {
    const targetIds = this.defaultTargets(kind);
    if (kind !== 'folders') return { kind, schedule: { ...MANUAL }, targetIds, retention: { ...RETENTION }, nextDueAt: null, lastScheduledAt: null };
    const text = this.legacyDb.prepare('select value from settings where key = ?').get(DEFAULT_SCHEDULE_SETTING) as { value: string } | undefined;
    const first = targetIds.length > 0 ? this.legacyTargets.get(targetIds[0]!) : null;
    return {
      kind,
      // Text that is no JSON stays text: scheduleOf refuses it as it refused a damaged area schedule.
      schedule: text === undefined ? { ...MANUAL } : storedSchedule(text.value) as Schedule,
      targetIds,
      retention: first?.retention ?? { ...RETENTION },
      nextDueAt: first?.nextDueAt ?? null,
      lastScheduledAt: first?.lastScheduledAt ?? null,
    };
  }

  /**
   * Writes what the patch names (undefined is
   * kept) where schema 5 keeps it: targetIds as the default targets and as the
   * targets of every entry of the area; for the folders the schedule as the
   * overall schedule, the retention to every target of the area, the due time
   * to its first target. Docker and VMs keep only their targets.
   */
  update(kind: AreaKind, patch: Partial<Omit<Area, 'kind'>>): Area {
    this.legacyDb.exec('savepoint update_area');
    try {
      if (patch.targetIds !== undefined) {
        this.setDefaultTargets(kind, patch.targetIds);
        this.legacyDb.prepare('update items set target_ids = ? where kind = ?').run(JSON.stringify(patch.targetIds), kind);
      }
      if (kind === 'folders') {
        if (patch.schedule !== undefined) {
          this.legacyDb
            .prepare('insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value')
            .run(DEFAULT_SCHEDULE_SETTING, JSON.stringify(patch.schedule));
        }
        const targetIds = this.defaultTargets(kind);
        const retention = patch.retention;
        if (retention !== undefined) for (const id of targetIds) this.legacyTargets.setRetention(id, retention);
        const first = targetIds[0];
        if (first !== undefined) this.legacyTargets.setDue(first, { nextDueAt: patch.nextDueAt, lastScheduledAt: patch.lastScheduledAt });
      }
      this.legacyDb.exec('release update_area');
    } catch (err) {
      this.legacyDb.exec('rollback to update_area');
      this.legacyDb.exec('release update_area');
      throw err;
    }
    return this.get(kind);
  }

  setTargets(kind: AreaKind, ids: string[]): void {
    this.update(kind, { targetIds: ids });
  }
}
