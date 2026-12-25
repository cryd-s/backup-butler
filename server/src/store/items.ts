import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind, Retention } from '../api-types.ts';
import { AreaStore } from './areas.ts';
import { inSavepoint } from './db.ts';
import { PairStore } from './pairs.ts';
import { shrinkExpectedKey } from './shrink-expected.ts';
import { sizeOutdatedKey } from './size-outdated.ts';
import { usualKey } from './usual.ts';
import { AlreadyAddedError } from './targets.ts';

export interface Item {
  id: string;
  kind: AreaKind;
  ref: string;
  name: string;
  enabled: boolean;
  excluded: string[];
  createdAt: string;
  /** The targets the entry is backed up to, as stored. */
  targetIds: string[];
  /** The entry's own numbers; null: like each target. */
  retention: Retention | null;
  /**
   * Target id → ISO time it was ticked or the entry was switched on, whichever came later (column ticked_at, Design
   * 5.1); only the targets in `targetIds`.
   */
  tickedAt: Record<string, string>;
}

/**
 * Etappe 16: of a folder entry, an exclusion deeper than the first level. Its `excluded` holds both: a name of the
 * first level never has a `/`, a deeper folder always (relative to the folder, its parts joined with `/` on every
 * platform). A container's `excluded` are absolute paths instead.
 */
export function isDeepExclusion(entry: string): boolean {
  return entry.includes('/');
}

/** What belongs to the folder itself, whatever the target. */
export interface SourceState {
  lastSizeBytes: number | null;
  /** The size before the folder shrank to less than half; while set, no old state of the entry is removed. */
  holdBytes: number | null;
}

interface ItemRow {
  id: string;
  kind: AreaKind;
  ref: string;
  name: string;
  enabled: number;
  excluded: string;
  created_at: string;
  target_ids: string;
  keep_daily: number | null;
  keep_weekly: number | null;
  keep_monthly: number | null;
  ticked_at: string;
}

const COLUMNS = 'id, kind, ref, name, enabled, excluded, created_at, target_ids, keep_daily, keep_weekly, keep_monthly, ticked_at';

/** Every target the time `at`. */
function tickedAll(targetIds: string[], at: string): Record<string, string> {
  return Object.fromEntries(targetIds.map((id) => [id, at]));
}

function retentionOf(row: ItemRow): Retention | null {
  const { keep_daily: daily, keep_weekly: weekly, keep_monthly: monthly } = row;
  if (daily === null && weekly === null && monthly === null) return null;
  // The store writes all three or none: anything else is damaged and is not read as either.
  if (daily === null || weekly === null || monthly === null) throw new Error(`Damaged retention of item ${row.id}`);
  return { daily, weekly, monthly };
}

function toItem(row: ItemRow): Item {
  return {
    id: row.id, kind: row.kind, ref: row.ref, name: row.name,
    enabled: row.enabled === 1,
    excluded: JSON.parse(row.excluded) as string[], // damaged JSON throws, on purpose
    createdAt: row.created_at,
    targetIds: JSON.parse(row.target_ids) as string[],
    retention: retentionOf(row),
    tickedAt: JSON.parse(row.ticked_at) as Record<string, string>,
  };
}

function pick<T>(patch: T | undefined, current: T): T {
  return patch !== undefined ? patch : current;
}

export class ItemStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly areas: AreaStore;
  private readonly pairs: PairStore;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
    this.areas = new AreaStore(db);
    this.pairs = new PairStore(db);
  }

  list(kind?: AreaKind): Item[] {
    const rows = (kind === undefined
      ? this.db.prepare(`select ${COLUMNS} from items order by rowid`).all()
      : this.db.prepare(`select ${COLUMNS} from items where kind = ? order by rowid`).all(kind)) as unknown as ItemRow[];
    return rows.map(toItem);
  }

  get(id: string): Item | null {
    const row = this.db.prepare(`select ${COLUMNS} from items where id = ?`).get(id) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Without `targetIds` the folder ticks the default targets of the area (only targets that are there). */
  addFolder(folderPath: string, excluded: string[], targetIds?: string[], shownName?: string): Item {
    const taken = this.db.prepare('select 1 as found from items where kind = ? and ref = ?').get('folders', folderPath);
    if (taken) throw new AlreadyAddedError();
    const id = randomUUID();
    const name = shownName ?? (path.basename(folderPath) || folderPath);
    const targets = targetIds ?? this.areas.defaultTargets('folders');
    const now = this.now().toISOString();
    this.db
      .prepare(
        'insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids, ticked_at) values (?, ?, ?, ?, 1, ?, ?, ?, ?)',
      )
      .run(
        id, 'folders', folderPath, name, JSON.stringify(excluded), now, JSON.stringify(targets),
        JSON.stringify(tickedAll(targets, now)),
      );
    return this.get(id)!;
  }

  /**
   * Changes what the patch names; `retention` null: like each target. Keeps ticked_at (Design 5.1): switched on, every
   * target gets the time now; a newly ticked target gets the time now; a target no longer ticked leaves the map.
   */
  update(id: string, patch: { enabled?: boolean; excluded?: string[]; targetIds?: string[]; retention?: Retention | null }): Item {
    const current = this.get(id);
    if (!current) throw new Error(`Unknown item ${id}`);
    const retention = pick(patch.retention, current.retention);
    const enabled = pick(patch.enabled, current.enabled);
    const targetIds = pick(patch.targetIds, current.targetIds);
    const now = this.now().toISOString();
    const tickedAt = enabled && !current.enabled
      ? tickedAll(targetIds, now)
      : Object.fromEntries(targetIds.map((target) => [target, current.tickedAt[target] ?? now]));
    this.db
      .prepare(
        'update items set enabled = ?, excluded = ?, target_ids = ?, keep_daily = ?, keep_weekly = ?, keep_monthly = ?, ticked_at = ? where id = ?',
      )
      .run(
        enabled ? 1 : 0, JSON.stringify(pick(patch.excluded, current.excluded)), JSON.stringify(targetIds),
        retention?.daily ?? null, retention?.weekly ?? null, retention?.monthly ?? null, JSON.stringify(tickedAt), id,
      );
    return this.get(id)!;
  }

  /**
   * Etappe 9 (R15): `work` in one savepoint over the database of the store, for the bulk order (Design 8.4 step 4):
   * everything it writes stays, or nothing when it throws (rolled back, then thrown on). Nests in a transaction of the
   * caller; the name is a plain word.
   */
  inSavepoint<T>(name: string, work: () => T): T {
    return inSavepoint(this.db, name, work);
  }

  remove(id: string): void {
    // Its pairs and its state go with it (foreign keys).
    const result = this.db.prepare('delete from items where id = ?').run(id);
    if (Number(result.changes) === 0) throw new Error(`Unknown item ${id}`);
    // Etappe 16: and the mark of a shrink it expected, a row of the settings without a key of its own to cascade.
    this.db.prepare('delete from settings where key = ?').run(shrinkExpectedKey(id));
    // Beta, 20.12.2026: and the mark that its size was measured with other subfolders.
    this.db.prepare('delete from settings where key = ?').run(sizeOutdatedKey(id));
    // Etappe 21: and what was usual for it, in every target.
    this.db.prepare('delete from settings where substr(key, 1, length(?1)) = ?1').run(usualKey(id, ''));
  }

  sourceState(id: string): SourceState {
    const row = this.db.prepare('select last_size_bytes, hold_bytes from item_state where item_id = ?').get(id) as
      | { last_size_bytes: number | null; hold_bytes: number | null }
      | undefined;
    return { lastSizeBytes: row?.last_size_bytes ?? null, holdBytes: row?.hold_bytes ?? null };
  }

  /**
   * Etappe 11 (T7.3, E11-11): the sum of the last sizes of the switched-on entries, a missing size counting 0. Stays the
   * same while Docker or libvirt cannot be reached, unlike the head of the overview, which then leaves entries out.
   */
  protectedSum(): number {
    const row = this.db
      .prepare(
        `select coalesce(sum(s.last_size_bytes), 0) as bytes from items i join item_state s on s.item_id = i.id where i.enabled = 1`,
      )
      .get() as { bytes: number };
    return row.bytes;
  }

  /** Changes what the patch names; null clears. */
  setSourceState(id: string, patch: Partial<SourceState>): void {
    const current = this.sourceState(id);
    this.db
      .prepare(
        `insert into item_state (item_id, last_size_bytes, hold_bytes) values (?, ?, ?)
         on conflict (item_id) do update set last_size_bytes = excluded.last_size_bytes, hold_bytes = excluded.hold_bytes`,
      )
      .run(id, pick(patch.lastSizeBytes, current.lastSizeBytes), pick(patch.holdBytes, current.holdBytes));
  }
}
