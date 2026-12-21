import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SHUTDOWN_WAIT_DEFAULT_S, SHUTDOWN_WAIT_MAX_S, SHUTDOWN_WAIT_MIN_S } from '../limits.ts';
import { UUID_PATTERN } from '../vm/types.ts';
import type { AreaStore } from './areas.ts';
import type { ItemStore, Item } from './items.ts';
import { readHidden, setHidden, unhide } from './hidden-entries.ts';
import type { SettingsStore } from './settings.ts';

/** The settings key of the UUIDs the owner has seen (a JSON list, lower case). */
const SEEN_KEY = 'vms_seen';
const INTRO_KEY = 'vms_intro_shown';

/** What a VM has beside its entry in `items` (Design 5, table vms); nothing secret. */
export interface VmSettings {
  itemId: string;
  shutdownWaitSeconds: number;
  forceOff: boolean;
  startFailedAt: string | null;
  restoreIncompleteAt: string | null;
}

interface VmRow {
  item_id: string;
  shutdown_wait_seconds: number;
  force_off: number;
  start_failed_at: string | null;
  restore_incomplete_at: string | null;
}

/** The UUID as the app keeps it (lower case); TypeError when it is none. */
function uuidOf(uuid: string): string {
  const lower = typeof uuid === 'string' ? uuid.toLowerCase() : '';
  if (!UUID_PATTERN.test(lower)) throw new TypeError('Not the UUID of a VM');
  return lower;
}

function checkName(name: string): void {
  if (typeof name !== 'string' || name.length === 0) throw new TypeError('Not the name of a VM');
}

/**
 * The VMs of the app (Design 5, VD22): an entry of items with kind 'vms', ref = the UUID in lower case, name = the name
 * in Unraid; a row in vms with the wait, the switch „hart ausschalten" and the two marks. Only UUID, name and numbers.
 */
export class VmStore {
  private readonly db: DatabaseSync;
  private readonly items: ItemStore;
  private readonly areas: AreaStore;
  private readonly settingsStore: SettingsStore;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, items: ItemStore, areas: AreaStore, settings: SettingsStore, now: () => Date = () => new Date()) {
    this.db = db;
    this.items = items;
    this.areas = areas;
    this.settingsStore = settings;
    this.now = now;
  }

  /** The entry of a VM (kind 'vms', ref = the UUID in lower case); null without one or for a text that is no UUID. */
  byUuid(uuid: string): Item | null {
    const lower = typeof uuid === 'string' ? uuid.toLowerCase() : '';
    if (!UUID_PATTERN.test(lower)) return null;
    const row = this.db.prepare("select id from items where kind = 'vms' and ref = ?").get(lower) as { id: string } | undefined;
    return row === undefined ? null : this.items.get(row.id);
  }

  /** The row of the VM; without a row in vms the defaults. */
  settings(itemId: string): VmSettings {
    const row = this.db
      .prepare('select item_id, shutdown_wait_seconds, force_off, start_failed_at, restore_incomplete_at from vms where item_id = ?')
      .get(itemId) as VmRow | undefined;
    if (row === undefined) {
      return { itemId, shutdownWaitSeconds: SHUTDOWN_WAIT_DEFAULT_S, forceOff: false, startFailedAt: null, restoreIncompleteAt: null };
    }
    return {
      itemId: row.item_id,
      shutdownWaitSeconds: row.shutdown_wait_seconds,
      forceOff: row.force_off === 1,
      startFailedAt: row.start_failed_at,
      restoreIncompleteAt: row.restore_incomplete_at,
    };
  }

  /**
   * One savepoint (alone or inside a transaction of the caller): the entry in items (switched off, nothing excluded,
   * the default targets of the area 'vms'), its row in vms (the defaults), and the UUID into vms_seen. An entry that
   * is there is returned unchanged. TypeError for a text that is no UUID or an empty name.
   */
  ensureItem(uuid: string, name: string): Item {
    const ref = uuidOf(uuid);
    checkName(name);
    const there = this.byUuid(ref);
    if (there !== null) return there;
    const id = randomUUID();
    const targets = this.areas.preselected('vms');
    this.db.exec('savepoint ensure_vm');
    try {
      this.db
        .prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values (?, 'vms', ?, ?, 0, '[]', ?, ?)")
        .run(id, ref, name, this.now().toISOString(), JSON.stringify(targets));
      this.db.prepare('insert into vms (item_id) values (?)').run(id);
      this.addSeen([ref]);
      this.db.exec('release ensure_vm');
    } catch (err) {
      this.db.exec('rollback to ensure_vm');
      this.db.exec('release ensure_vm');
      throw err;
    }
    return this.items.get(id)!;
  }

  /** The name follows Unraid (Design 5); the UUID stays. */
  rename(itemId: string, name: string): void {
    checkName(name);
    const result = this.db.prepare("update items set name = ? where id = ? and kind = 'vms'").run(name, itemId);
    if (Number(result.changes) === 0) throw new Error(`Unknown VM ${itemId}`);
  }

  /** RangeError unless a whole number from SHUTDOWN_WAIT_MIN_S to SHUTDOWN_WAIT_MAX_S. */
  setShutdownWait(itemId: string, seconds: number): void {
    if (!Number.isInteger(seconds) || seconds < SHUTDOWN_WAIT_MIN_S || seconds > SHUTDOWN_WAIT_MAX_S) {
      throw new RangeError(`The wait must be a whole number from ${SHUTDOWN_WAIT_MIN_S} to ${SHUTDOWN_WAIT_MAX_S} seconds`);
    }
    this.write('shutdown_wait_seconds', seconds, itemId);
  }

  setForceOff(itemId: string, on: boolean): void {
    this.write('force_off', on ? 1 : 0, itemId);
  }

  /** null clears the mark. */
  markStartFailed(itemId: string, at: string | null): void {
    this.write('start_failed_at', at, itemId);
  }

  /** null clears the mark. */
  markRestoreIncomplete(itemId: string, at: string | null): void {
    this.write('restore_incomplete_at', at, itemId);
  }

  /** The UUIDs in vms_seen, in the order of arrival; empty while the key is missing. */
  seenUuids(): string[] {
    const value = this.settingsStore.get(SEEN_KEY);
    return value === null ? [] : (JSON.parse(value) as string[]); // damaged JSON throws, on purpose
  }

  /** Adds the UUIDs (lower case) to vms_seen (the key is made when missing); none twice, the order of arrival. */
  addSeen(uuids: readonly string[]): void {
    const seen = this.seenUuids();
    const known = new Set(seen);
    for (const uuid of uuids) {
      const ref = uuidOf(uuid);
      if (!known.has(ref)) {
        known.add(ref);
        seen.push(ref);
      }
    }
    this.settingsStore.set(SEEN_KEY, JSON.stringify(seen));
  }

  /** The UUIDs the owner hid from the list (switched-off VMs), by UUID: a VM without a row can be hidden. */
  hiddenUuids(): string[] {
    return readHidden(this.settingsStore, 'vms');
  }

  /** Hides or shows one VM; UUIDs that are not in `known` any more are dropped. */
  setHidden(uuid: string, hidden: boolean, known: Iterable<string>): void {
    setHidden(this.settingsStore, 'vms', uuidOf(uuid), hidden, known);
  }

  /** Takes VMs out of the hidden list (switching on does that); no write when none of them is in it. */
  unhide(uuids: Iterable<string>): void {
    unhide(this.settingsStore, 'vms', [...uuids].map(uuidOf));
  }

  introShown(): boolean {
    return this.settingsStore.get(INTRO_KEY) !== null;
  }

  setIntroShown(): void {
    this.settingsStore.set(INTRO_KEY, '1');
  }

  /** One column of the row in vms; the row is made when it is missing (Design 5: a row comes with the first setting). */
  private write(column: 'shutdown_wait_seconds' | 'force_off' | 'start_failed_at' | 'restore_incomplete_at', value: string | number | null, itemId: string): void {
    const item = this.db.prepare("select 1 as found from items where id = ? and kind = 'vms'").get(itemId);
    if (item === undefined) throw new Error(`Unknown VM ${itemId}`);
    this.db
      .prepare(`insert into vms (item_id, ${column}) values (?, ?) on conflict (item_id) do update set ${column} = excluded.${column}`)
      .run(itemId, value);
  }
}
