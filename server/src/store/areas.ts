import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind } from '../api-types.ts';

/**
 * What the areas keep in schema 5: the targets a new entry ticks beforehand. The schedule, the numbers of states and the
 * due time belong to the targets and the folders.
 */
export class AreaStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** The ids as stored, in order; damaged JSON throws, on purpose. */
  private storedTargets(kind: AreaKind): string[] {
    const row = this.db.prepare('select target_ids from areas where kind = ?').get(kind) as { target_ids: string } | undefined;
    return row === undefined ? [] : JSON.parse(row.target_ids) as string[];
  }

  /** The targets a new entry of the area ticks: the stored list without targets that are gone. */
  defaultTargets(kind: AreaKind): string[] {
    const stored = this.storedTargets(kind);
    if (stored.length === 0) return [];
    const present = new Set((this.db.prepare('select id from targets').all() as unknown as { id: string }[]).map((row) => row.id));
    return stored.filter((id) => present.has(id));
  }

  /**
   * What a new entry of docker or vms ticks when it is switched on (Etappe 9, 8.5): the targets that every switched-on
   * entry of the kind ticks and that are still there, in the order of the first one. None switched on, or nothing in
   * common: `defaultTargets(kind)` as before.
   */
  preselected(kind: AreaKind): string[] {
    const rows = this.db.prepare('select target_ids from items where kind = ? and enabled = 1 order by rowid').all(kind) as unknown as { target_ids: string }[];
    if (rows.length === 0) return this.defaultTargets(kind);
    const present = new Set((this.db.prepare('select id from targets').all() as unknown as { id: string }[]).map((row) => row.id));
    const lists = rows.map((row) => (JSON.parse(row.target_ids) as string[]).filter((id) => present.has(id)));
    const common = lists[0]!.filter((id) => lists.every((list) => list.includes(id)));
    return common.length === 0 ? this.defaultTargets(kind) : common;
  }

  /** Stores the list as given; makes the row when it is missing. */
  setDefaultTargets(kind: AreaKind, ids: string[]): void {
    this.db
      .prepare('insert into areas (kind, target_ids) values (?, ?) on conflict (kind) do update set target_ids = excluded.target_ids')
      .run(kind, JSON.stringify(ids));
  }
}
