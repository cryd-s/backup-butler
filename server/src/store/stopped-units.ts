import type { DatabaseSync } from 'node:sqlite';

/** What the app stops: a container (key: its id) or a VM (key: its UUID). */
export type UnitKind = 'container' | 'vm';

/** What the app stopped and has not started again (Design 4): written before the stop, removed after the start. */
export interface StoppedUnit {
  kind: UnitKind;
  /** The id of the container, not its name, so that a rename during the run does not lose it; the UUID of a VM. */
  unitId: string;
  name: string;
  itemId: string | null;
  runId: string | null;
  purpose: 'backup' | 'restore';
  stoppedAt: string;
  /** Nur bei 'vm': die Wartezeit, mit der das Herunterfahren begann. */
  waitSeconds?: number | null;
}

interface UnitRow {
  kind: UnitKind;
  unit_id: string;
  name: string;
  item_id: string | null;
  run_id: string | null;
  purpose: 'backup' | 'restore';
  stopped_at: string;
  wait_seconds: number | null;
}

function toUnit(row: UnitRow): StoppedUnit {
  const unit: StoppedUnit = {
    kind: row.kind, unitId: row.unit_id, name: row.name, itemId: row.item_id, runId: row.run_id,
    purpose: row.purpose, stoppedAt: row.stopped_at,
  };
  // An entry of a container carries no wait: its shape stays as it was before VMs (VP9).
  if (row.kind === 'vm' || row.wait_seconds !== null) unit.waitSeconds = row.wait_seconds;
  return unit;
}

export class StoppedUnitStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  /** insert or replace in a transaction of its own; returns only after the commit. */
  add(unit: Omit<StoppedUnit, 'stoppedAt'>): void {
    this.db.exec('begin immediate');
    try {
      this.db
        .prepare(
          'insert or replace into stopped_units (kind, unit_id, name, item_id, run_id, purpose, stopped_at, wait_seconds) values (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          unit.kind, unit.unitId, unit.name, unit.itemId, unit.runId, unit.purpose, this.now().toISOString(),
          unit.waitSeconds ?? null,
        );
      this.db.exec('commit');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('rollback');
      throw err;
    }
  }

  remove(kind: UnitKind, unitId: string): void {
    this.db.prepare('delete from stopped_units where kind = ? and unit_id = ?').run(kind, unitId);
  }

  has(kind: UnitKind, unitId: string): boolean {
    return this.db.prepare('select 1 as found from stopped_units where kind = ? and unit_id = ?').get(kind, unitId) !== undefined;
  }

  /**
   * Nur die Art `kind` (Vorgabe 'container', VP9), nach stopped_at, dann rowid. The code of the containers never sees
   * an entry of a VM; who wants every entry asks for both kinds.
   */
  list(kind: UnitKind = 'container'): StoppedUnit[] {
    const rows = this.db
      .prepare(
        'select kind, unit_id, name, item_id, run_id, purpose, stopped_at, wait_seconds from stopped_units where kind = ? order by stopped_at, rowid',
      )
      .all(kind) as unknown as UnitRow[];
    return rows.map(toUnit);
  }
}
