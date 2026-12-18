import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind, Retention, Schedule } from '../api-types.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';
import { scheduleOf } from '../schedule/next.ts';
import { inSavepoint } from './db.ts';
import { retentionOf } from './retention.ts';
import { storedSchedule } from './targets.ts';

// Etappe 9 (Design 2, schema 13): a schedule and numbers of their own for one kind in one target. A row exists only
// while the kind has something of its own; without one the kind follows its target (Design 3).

export interface TargetKindRow {
  targetId: string; kind: AreaKind;
  /** null: wie das Ziel. Gespeicherter Text, der kein JSON ist, kommt als dieser Text zurück (scheduleOf lehnt ihn ab), wie Target.schedule. */
  schedule: Schedule | string | null;
  nextDueAt: string | null; lastScheduledAt: string | null;
  /** null: wie das Ziel. */
  retention: Retention | null;
}

interface KindDbRow {
  target_id: string;
  kind: AreaKind;
  schedule: string | null;
  next_due_at: string | null;
  last_scheduled_at: string | null;
  keep_daily: number | null;
  keep_weekly: number | null;
  keep_monthly: number | null;
}

const COLUMNS = 'target_id, kind, schedule, next_due_at, last_scheduled_at, keep_daily, keep_weekly, keep_monthly';
/** The order of AREA_KINDS. */
const IN_ORDER = "order by case kind when 'folders' then 0 when 'docker' then 1 else 2 end";

function toRow(row: KindDbRow): TargetKindRow {
  return {
    targetId: row.target_id, kind: row.kind,
    schedule: row.schedule === null ? null : storedSchedule(row.schedule),
    nextDueAt: row.next_due_at, lastScheduledAt: row.last_scheduled_at,
    // Numbers retentionOf would not take (written past the store) are never numbers of the kind: it keeps the target's.
    retention: row.keep_daily === null
      ? null
      : retentionOf({ daily: row.keep_daily, weekly: row.keep_weekly, monthly: row.keep_monthly }),
  };
}

export class TargetKindStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Nur Arten mit Eigenem, Reihenfolge AREA_KINDS. */
  list(targetId: string): TargetKindRow[] {
    const rows = this.db.prepare(`select ${COLUMNS} from target_kinds where target_id = ? ${IN_ORDER}`).all(targetId);
    return (rows as unknown as KindDbRow[]).map(toRow);
  }

  get(targetId: string, kind: AreaKind): TargetKindRow | null {
    const row = this.db.prepare(`select ${COLUMNS} from target_kinds where target_id = ? and kind = ?`).get(targetId, kind);
    return row === undefined ? null : toRow(row as unknown as KindDbRow);
  }

  /**
   * Ändert, was own nennt (undefined bleibt; null = wie das Ziel). schedule → null leert auch next_due_at und
   * last_scheduled_at. nextDueAt: undefined bleibt. Beide null danach: Zeile gelöscht. Wirft TypeError für einen
   * Zeitplan, den scheduleOf nicht nimmt, für Zahlen, die retentionOf nicht nimmt, und Error für ein unbekanntes Ziel.
   * A kind without a schedule of its own keeps no due time: one given with it is not stored. Everything is checked
   * before anything is written.
   */
  set(
    targetId: string, kind: AreaKind, own: { schedule?: Schedule | null; retention?: Retention | null }, nextDueAt?: string | null,
  ): void {
    if (!AREA_KINDS.includes(kind)) throw new TypeError('Not a kind of entry');
    let schedule: Schedule | null | undefined = own.schedule;
    if (schedule !== undefined && schedule !== null) {
      schedule = scheduleOf(schedule);
      if (schedule === null) throw new TypeError('Not a schedule');
    }
    let retention: Retention | null | undefined = own.retention;
    if (retention !== undefined && retention !== null) {
      retention = retentionOf(retention);
      if (retention === null) throw new TypeError('Not numbers of states to keep');
    }
    if (this.db.prepare('select 1 as found from targets where id = ?').get(targetId) === undefined) {
      throw new Error(`Unknown target ${targetId}`);
    }
    const stored = this.db.prepare(`select ${COLUMNS} from target_kinds where target_id = ? and kind = ?`)
      .get(targetId, kind) as unknown as KindDbRow | undefined;
    const scheduleText = schedule === undefined ? (stored?.schedule ?? null) : schedule === null ? null : JSON.stringify(schedule);
    const keep: [number | null, number | null, number | null] = retention === undefined
      ? [stored?.keep_daily ?? null, stored?.keep_weekly ?? null, stored?.keep_monthly ?? null]
      : retention === null ? [null, null, null] : [retention.daily, retention.weekly, retention.monthly];
    if (scheduleText === null && keep[0] === null) {
      this.db.prepare('delete from target_kinds where target_id = ? and kind = ?').run(targetId, kind);
      return;
    }
    const due = scheduleText === null ? null : nextDueAt === undefined ? (stored?.next_due_at ?? null) : nextDueAt;
    const last = scheduleText === null ? null : (stored?.last_scheduled_at ?? null);
    this.db
      .prepare(
        `insert into target_kinds (${COLUMNS}) values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (target_id, kind) do update set schedule = excluded.schedule, next_due_at = excluded.next_due_at,
         last_scheduled_at = excluded.last_scheduled_at, keep_daily = excluded.keep_daily, keep_weekly = excluded.keep_weekly,
         keep_monthly = excluded.keep_monthly`,
      )
      .run(targetId, kind, scheduleText, due, last, ...keep);
  }

  /** Nur, was due nennt; ohne Zeile: nichts. */
  setDue(targetId: string, kind: AreaKind, due: { nextDueAt?: string | null; lastScheduledAt?: string | null }): void {
    if (due.nextDueAt !== undefined) {
      this.db.prepare('update target_kinds set next_due_at = ? where target_id = ? and kind = ?').run(due.nextDueAt, targetId, kind);
    }
    if (due.lastScheduledAt !== undefined) {
      this.db
        .prepare('update target_kinds set last_scheduled_at = ? where target_id = ? and kind = ?')
        .run(due.lastScheduledAt, targetId, kind);
    }
  }

  /** Für PATCH /api/targets/:id (Aufgabe 3): inSavepoint über dieselbe Datenbank. */
  inSavepoint<T>(name: string, work: () => T): T {
    return inSavepoint(this.db, name, work);
  }
}
