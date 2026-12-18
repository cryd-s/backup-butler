import type { DatabaseSync } from 'node:sqlite';
import type { AreaKind } from '../api-types.ts';
import { AreaStore } from './areas.ts';
import type { ItemStore } from './items.ts';
import { PairStore, type PairState } from './pairs.ts';

// Tests only (left out of the build): the state of an entry as schema 4 kept it, over the pair with the first target of
// the area's default list. Production code reads and writes pairs and the source state of the folder directly.

/** The state of an entry as schema 4 kept it (until task 9). */
export interface ItemState {
  lastSuccessAt: string | null;
  lastDurationSeconds: number | null;
  lastSizeBytes: number | null;
  lastResult: 'ok' | 'warning' | 'error' | null;
  lastSnapshotId: string | null;
  /**
   * What the last stored backup warned of: files it could not read, or a
   * folder much smaller than before (while holdBytes is set), alone or with an
   * incomplete backup ('shrunk_unreadable', which confirming turns into
   * 'unreadable').
   */
  lastWarning: 'unreadable' | 'shrunk' | 'shrunk_unreadable' | null;
  /** The size before the folder shrank to less than half; while set, no old state of the entry is removed. */
  holdBytes: number | null;
}

const dbOf = (items: ItemStore): DatabaseSync => (items as unknown as { db: DatabaseSync }).db;

/** The target whose pair holds the legacy state: the first of the area's default targets that is there. */
function areaTarget(items: ItemStore, id: string): string | null {
  const row = dbOf(items).prepare('select kind from items where id = ?').get(id) as { kind: AreaKind } | undefined;
  if (row === undefined) return null;
  return new AreaStore(dbOf(items)).defaultTargets(row.kind)[0] ?? null;
}

/**
 * The form of schema 4, via the pair with the area's first target. Size and hold from the folder; a hold set turns the
 * pair's warning into 'shrunk' or 'shrunk_unreadable'.
 */
export function legacyState(items: ItemStore, id: string): ItemState {
  const source = items.sourceState(id);
  const target = areaTarget(items, id);
  const pair: PairState | null = target === null ? null : new PairStore(dbOf(items)).get(id, target);
  const unreadable = pair?.lastWarning === 'unreadable';
  return {
    lastSuccessAt: pair?.lastSuccessAt ?? null,
    lastDurationSeconds: pair?.lastDurationSeconds ?? null,
    lastSizeBytes: source.lastSizeBytes,
    lastResult: pair?.lastResult ?? null,
    lastSnapshotId: pair?.lastSnapshotId ?? null,
    lastWarning: source.holdBytes !== null ? (unreadable ? 'shrunk_unreadable' : 'shrunk') : unreadable ? 'unreadable' : null,
    holdBytes: source.holdBytes,
  };
}

/**
 * Size and hold go to the folder; the rest to the pair with the area's target, made when it is missing ('shrunk' is no
 * warning of the pair, 'shrunk_unreadable' is 'unreadable'; a success makes the pair complete). Without an area target
 * the pair fields are dropped.
 */
export function legacySetState(items: ItemStore, id: string, patch: Partial<ItemState>): void {
  const db = dbOf(items);
  const pairs = new PairStore(db);
  const { lastSizeBytes, holdBytes, lastWarning, ...rest } = patch;
  const pairPatch: Parameters<PairStore['update']>[2] = {};
  if (rest.lastSuccessAt !== undefined) pairPatch.lastSuccessAt = rest.lastSuccessAt;
  if (rest.lastDurationSeconds !== undefined) pairPatch.lastDurationSeconds = rest.lastDurationSeconds;
  if (rest.lastResult !== undefined) pairPatch.lastResult = rest.lastResult;
  if (rest.lastSnapshotId !== undefined) pairPatch.lastSnapshotId = rest.lastSnapshotId;
  if (lastWarning !== undefined) pairPatch.lastWarning = lastWarning === 'unreadable' || lastWarning === 'shrunk_unreadable' ? 'unreadable' : null;
  if (typeof rest.lastSuccessAt === 'string') pairPatch.firstComplete = true;
  db.exec('savepoint set_item_state');
  try {
    if (lastSizeBytes !== undefined || holdBytes !== undefined) items.setSourceState(id, { lastSizeBytes, holdBytes });
    const target = Object.keys(pairPatch).length > 0 ? areaTarget(items, id) : null;
    if (target !== null) {
      pairs.ensure(id, target);
      pairs.update(id, target, pairPatch);
    }
    db.exec('release set_item_state');
  } catch (err) {
    db.exec('rollback to set_item_state');
    db.exec('release set_item_state');
    throw err;
  }
}
