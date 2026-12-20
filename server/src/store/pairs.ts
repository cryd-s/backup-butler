import type { DatabaseSync } from 'node:sqlite';
import { INTERNET_KINDS } from '../targets/kinds.ts';

export interface PairKey { itemId: string; targetId: string }

/** What the backups of one folder into one target left. */
export interface PairState extends PairKey {
  lastSuccessAt: string | null;
  lastDurationSeconds: number | null;
  lastResult: 'ok' | 'warning' | 'error' | null;
  /** Files the last stored backup could not read. */
  lastWarning: 'unreadable' | null;
  lastSnapshotId: string | null;
  /** A complete state of the folder is in the target. */
  firstComplete: boolean;
  /** The first upload over the internet; null while it was never tried. */
  upload: { doneBytes: number; totalBytes: number | null; rateBytesPerSecond: number | null; progressAt: string | null } | null;
}

interface PairRow {
  item_id: string;
  target_id: string;
  last_success_at: string | null;
  last_duration_seconds: number | null;
  last_result: PairState['lastResult'];
  last_warning: PairState['lastWarning'];
  last_snapshot_id: string | null;
  first_complete: number;
  upload_done_bytes: number | null;
  upload_total_bytes: number | null;
  upload_rate: number | null;
  upload_progress_at: string | null;
}

const COLUMNS = `item_id, target_id, last_success_at, last_duration_seconds, last_result, last_warning, last_snapshot_id,
  first_complete, upload_done_bytes, upload_total_bytes, upload_rate, upload_progress_at`;

function toPair(row: PairRow): PairState {
  return {
    itemId: row.item_id, targetId: row.target_id,
    lastSuccessAt: row.last_success_at, lastDurationSeconds: row.last_duration_seconds, lastResult: row.last_result,
    lastWarning: row.last_warning, lastSnapshotId: row.last_snapshot_id, firstComplete: row.first_complete === 1,
    upload: row.upload_done_bytes === null ? null : {
      doneBytes: row.upload_done_bytes, totalBytes: row.upload_total_bytes,
      rateBytesPerSecond: row.upload_rate, progressAt: row.upload_progress_at,
    },
  };
}

/** Columns of the fields a patch may name. */
const FIELDS = {
  lastSuccessAt: 'last_success_at',
  lastDurationSeconds: 'last_duration_seconds',
  lastResult: 'last_result',
  lastWarning: 'last_warning',
  lastSnapshotId: 'last_snapshot_id',
  firstComplete: 'first_complete',
} as const satisfies Record<keyof Omit<PairState, 'itemId' | 'targetId' | 'upload'>, string>;

const UPLOAD_FIELDS = {
  doneBytes: 'upload_done_bytes',
  totalBytes: 'upload_total_bytes',
  rateBytesPerSecond: 'upload_rate',
  progressAt: 'upload_progress_at',
} as const;

type SqlValue = string | number | null;

/** Woher der zählende Stand eines Paars kam (Design 7): Kennung des Ziels (ohne Fremdschlüssel) und Zeit des Stands in T. */
export interface CopiedFrom { targetId: string; stateAt: string }

export class PairStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(itemId: string, targetId: string): PairState | null {
    const row = this.db
      .prepare(`select ${COLUMNS} from item_target_state where item_id = ? and target_id = ?`)
      .get(itemId, targetId) as PairRow | undefined;
    return row ? toPair(row) : null;
  }

  /** In the order the rows were made. */
  ofItem(itemId: string): PairState[] {
    const rows = this.db
      .prepare(`select ${COLUMNS} from item_target_state where item_id = ? order by rowid`)
      .all(itemId) as unknown as PairRow[];
    return rows.map(toPair);
  }

  /** In the order the rows were made. */
  ofTarget(targetId: string): PairState[] {
    const rows = this.db
      .prepare(`select ${COLUMNS} from item_target_state where target_id = ? order by rowid`)
      .all(targetId) as unknown as PairRow[];
    return rows.map(toPair);
  }

  /** Makes the row when it is missing, keeps it when it is there. */
  ensure(itemId: string, targetId: string): PairState {
    this.db.prepare('insert or ignore into item_target_state (item_id, target_id) values (?, ?)').run(itemId, targetId);
    return this.get(itemId, targetId)!;
  }

  /** Changes what the patch names. Without a row: TypeError (nothing writes silently into nothing; ensure first). */
  update(itemId: string, targetId: string, patch: Partial<Omit<PairState, 'itemId' | 'targetId' | 'upload'>>): void {
    const sets: string[] = [];
    const values: SqlValue[] = [];
    for (const [field, column] of Object.entries(FIELDS) as [keyof typeof FIELDS, string][]) {
      const value = patch[field];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
    }
    this.write(itemId, targetId, sets, values);
  }

  /** Changes what the patch names. Without a row: TypeError. */
  setUpload(
    itemId: string, targetId: string,
    patch: { doneBytes?: number; totalBytes?: number | null; progressAt?: string | null; rateBytesPerSecond?: number | null },
  ): void {
    const sets: string[] = [];
    const values: SqlValue[] = [];
    for (const [field, column] of Object.entries(UPLOAD_FIELDS) as [keyof typeof UPLOAD_FIELDS, string][]) {
      const value = patch[field];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    this.write(itemId, targetId, sets, values);
  }

  /**
   * The folder backs up other subfolders now (beta, 20.12.2026): what its first uploads that began and did not end have
   * counted belongs to the old choice. Each counts anew: 0 of a total not known yet, grown `at`; the rate stays, the
   * line is the same. With `targetId` only that pair. Gives how many rows it changed; none is no error.
   */
  restartUploads(itemId: string, at: string, targetId?: string): number {
    const result = this.db
      .prepare(
        `update item_target_state set upload_done_bytes = 0, upload_total_bytes = null, upload_progress_at = ?
         where item_id = ? and first_complete = 0 and upload_done_bytes is not null
           ${targetId === undefined ? '' : 'and target_id = ?'}`,
      )
      .run(at, itemId, ...(targetId === undefined ? [] : [targetId]));
    return Number(result.changes);
  }

  /** null: kein Paar, oder sein Stand wurde direkt gesichert. */
  copied(itemId: string, targetId: string): CopiedFrom | null {
    const row = this.db
      .prepare('select copied_from, copied_state_at from item_target_state where item_id = ? and target_id = ?')
      .get(itemId, targetId) as { copied_from: string | null; copied_state_at: string | null } | undefined;
    if (!row || row.copied_from === null || row.copied_state_at === null) return null;
    return { targetId: row.copied_from, stateAt: row.copied_state_at };
  }

  /** Beide Spalten zusammen; null leert beide (nach jedem direkten Backup). Ohne Paar: TypeError (wie update). */
  setCopied(itemId: string, targetId: string, copied: CopiedFrom | null): void {
    this.write(
      itemId, targetId, ['copied_from = ?', 'copied_state_at = ?'],
      copied === null ? [null, null] : [copied.targetId, copied.stateAt],
    );
  }

  remove(itemId: string, targetId: string): void {
    this.db.prepare('delete from item_target_state where item_id = ? and target_id = ?').run(itemId, targetId);
  }

  /**
   * The first uploads that began and did not end (S8): not complete, begun
   * (upload_done_bytes set), the folder switched on and still ticking the
   * target, the target over the internet. By folder (items.rowid), then in the
   * order of the runs. With `targetId` only that target's.
   */
  resumable(targetId?: string): PairKey[] {
    const kinds = [...INTERNET_KINDS];
    const rows = this.db
      .prepare(
        `select p.item_id, p.target_id from item_target_state p
         join items i on i.id = p.item_id
         join targets t on t.id = p.target_id
         where p.first_complete = 0 and p.upload_done_bytes is not null and i.enabled = 1
           and exists (select 1 from json_each(i.target_ids) j where j.value = p.target_id)
           and t.kind in (${kinds.map(() => '?').join(', ')})
           ${targetId === undefined ? '' : 'and p.target_id = ?'}
         order by i.rowid, t.created_at, t.id`,
      )
      .all(...kinds, ...(targetId === undefined ? [] : [targetId])) as unknown as { item_id: string; target_id: string }[];
    return rows.map((row) => ({ itemId: row.item_id, targetId: row.target_id }));
  }

  private write(itemId: string, targetId: string, sets: string[], values: SqlValue[]): void {
    if (sets.length === 0) {
      if (this.get(itemId, targetId) === null) throw new TypeError(`No pair of item ${itemId} and target ${targetId}`);
      return;
    }
    const result = this.db
      .prepare(`update item_target_state set ${sets.join(', ')} where item_id = ? and target_id = ?`)
      .run(...values, itemId, targetId);
    if (Number(result.changes) === 0) throw new TypeError(`No pair of item ${itemId} and target ${targetId}`);
  }
}
