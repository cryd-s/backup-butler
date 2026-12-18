import type { DatabaseSync } from 'node:sqlite';
import type { OverviewAmount } from '../api-types.ts';

/**
 * Neues Aussehen (Etappe 11, T7.3): the protected amount at the end of the last backup run of each day, a row per day
 * ('YYYY-MM-DD' in the server's time zone). History only: never exported into the settings of a target.
 */
export class ProtectedDayStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** The value of `day`; a later one of the same day replaces it (the last one wins). */
  record(day: string, bytes: number, at: string): void {
    this.db
      .prepare(
        `insert into protected_days (day, bytes, at) values (?, ?, ?)
         on conflict (day) do update set bytes = excluded.bytes, at = excluded.at`,
      )
      .run(day, bytes, at);
  }

  /** The days from `day` on, `day` included, oldest first. */
  since(day: string): OverviewAmount[] {
    const rows = this.db.prepare('select day, bytes from protected_days where day >= ? order by day').all(day) as unknown as OverviewAmount[];
    return rows.map((row) => ({ day: row.day, bytes: row.bytes }));
  }

  /** Removes the days before `day`; how many went. */
  purgeBefore(day: string): number {
    return Number(this.db.prepare('delete from protected_days where day < ?').run(day).changes);
  }
}
