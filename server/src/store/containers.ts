import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { findCircle } from '../docker/groups.ts';
import { CONTAINER_NAME } from '../docker/types.ts';
import { STOP_WAIT_MAX_S, STOP_WAIT_MIN_S } from '../limits.ts';
import { AreaStore } from './areas.ts';
import { ItemStore, type Item } from './items.ts';
import { SettingsStore } from './settings.ts';

/** The settings key of the names the owner has seen (a JSON list); missing: the first look after the update. */
const SEEN_KEY = 'docker_seen';
const INTRO_KEY = 'docker_intro_shown';

/** „braucht" would close a circle (Design 5); `chain` in names, e.g. ['MariaDB', 'Nextcloud', 'MariaDB']. */
export class NeedsCircleError extends Error {
  readonly chain: string[];

  constructor(chain: string[]) {
    super('The needs would close a circle');
    this.name = 'NeedsCircleError';
    this.chain = chain;
  }
}

/** A folder the app set aside while restoring a whole container (Design 2 `set_aside`, P53). */
export interface SetAsideRow {
  id: string;
  /** null: the entry was removed since. */
  itemId: string | null;
  path: string;
  originalPath: string;
  createdAt: string;
  sizeBytes: number | null;
}

interface SetAsideDbRow {
  id: string;
  item_id: string | null;
  path: string;
  original_path: string;
  created_at: string;
  size_bytes: number | null;
}

/** What a container has beside its entry in `items` (Design 2). */
export interface ContainerSettings {
  itemId: string;
  stopWaitSeconds: number;
  /** Only the decisions of the owner: source path -> ticked. */
  pathChoices: Record<string, boolean>;
  lastContainerId: string | null;
  startFailedAt: string | null;
}

interface ContainerRow {
  item_id: string;
  stop_wait_seconds: number;
  path_choices: string;
  last_container_id: string | null;
  start_failed_at: string | null;
}

function toSettings(row: ContainerRow): ContainerSettings {
  return {
    itemId: row.item_id,
    stopWaitSeconds: row.stop_wait_seconds,
    pathChoices: JSON.parse(row.path_choices) as Record<string, boolean>, // damaged JSON throws, on purpose
    lastContainerId: row.last_container_id,
    startFailedAt: row.start_failed_at,
  };
}

export class ContainerStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly items: ItemStore;
  private readonly areas: AreaStore;
  private readonly settingsStore: SettingsStore;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
    this.items = new ItemStore(db, now);
    this.areas = new AreaStore(db);
    this.settingsStore = new SettingsStore(db);
  }

  /** The entry of a container (items.kind = 'docker', ref = name, case as stored); null without a row. */
  byName(name: string): Item | null {
    const row = this.db.prepare("select id from items where kind = 'docker' and ref = ?").get(name) as { id: string } | undefined;
    return row === undefined ? null : this.items.get(row.id);
  }

  /** null without a row in containers. */
  settings(itemId: string): ContainerSettings | null {
    const row = this.db
      .prepare('select item_id, stop_wait_seconds, path_choices, last_container_id, start_failed_at from containers where item_id = ?')
      .get(itemId) as ContainerRow | undefined;
    return row === undefined ? null : toSettings(row);
  }

  /**
   * One transaction: the entry in items (off, nothing excluded, the default targets of the area) and its row in
   * containers (the defaults); the name goes into docker_seen. An entry that is there is returned unchanged.
   */
  ensureItem(name: string): Item {
    if (typeof name !== 'string' || !CONTAINER_NAME.test(name)) throw new TypeError('Not a name of a container');
    const there = this.byName(name);
    if (there !== null) return there;
    const id = randomUUID();
    const targets = this.areas.preselected('docker');
    this.db.exec('savepoint ensure_container');
    try {
      this.db
        .prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values (?, 'docker', ?, ?, 0, '[]', ?, ?)")
        .run(id, name, name, this.now().toISOString(), JSON.stringify(targets));
      this.db.prepare('insert into containers (item_id) values (?)').run(id);
      this.addSeen([name]);
      this.db.exec('release ensure_container');
    } catch (err) {
      this.db.exec('rollback to ensure_container');
      this.db.exec('release ensure_container');
      throw err;
    }
    return this.items.get(id)!;
  }

  /** RangeError unless a whole number from STOP_WAIT_MIN_S to STOP_WAIT_MAX_S. */
  setStopWait(itemId: string, seconds: number): void {
    if (!Number.isInteger(seconds) || seconds < STOP_WAIT_MIN_S || seconds > STOP_WAIT_MAX_S) {
      throw new RangeError(`The wait must be a whole number from ${STOP_WAIT_MIN_S} to ${STOP_WAIT_MAX_S} seconds`);
    }
    this.update('update containers set stop_wait_seconds = ? where item_id = ?', seconds, itemId);
  }

  setPathChoice(itemId: string, source: string, ticked: boolean): void {
    const current = this.requireSettings(itemId);
    const choices = { ...current.pathChoices, [source]: ticked };
    this.update('update containers set path_choices = ? where item_id = ?', JSON.stringify(choices), itemId);
  }

  setLastContainerId(itemId: string, containerId: string): void {
    this.update('update containers set last_container_id = ? where item_id = ?', containerId, itemId);
  }

  markStartFailed(itemId: string, at: string | null): void {
    this.update('update containers set start_failed_at = ? where item_id = ?', at, itemId);
  }

  /** The ids of the entries it needs, in the order they were made. */
  needs(itemId: string): string[] {
    const rows = this.db
      .prepare('select needs_item_id from container_needs where item_id = ? order by created_at, rowid')
      .all(itemId) as unknown as { needs_item_id: string }[];
    return rows.map((row) => row.needs_item_id);
  }

  /** The ids of the entries that need it, in the order the needs were made. */
  neededBy(itemId: string): string[] {
    const rows = this.db
      .prepare('select item_id from container_needs where needs_item_id = ? order by created_at, rowid')
      .all(itemId) as unknown as { item_id: string }[];
    return rows.map((row) => row.item_id);
  }

  /** The entries of containers: id -> rowid in items (the age, for the order of groups and ties, P34). */
  ranks(): Map<string, number> {
    const rows = this.db
      .prepare("select id, rowid as rank from items where kind = 'docker'")
      .all() as unknown as { id: string; rank: number }[];
    return new Map(rows.map((row) => [row.id, row.rank]));
  }

  /** What it needs, by name (items.ref) and whether that entry is switched on, in the order of needs(). */
  needsByName(itemId: string): { name: string; enabled: boolean }[] {
    const rows = this.db
      .prepare(`select i.ref as name, i.enabled as enabled from container_needs n join items i on i.id = n.needs_item_id
        where n.item_id = ? order by n.created_at, n.rowid`)
      .all(itemId) as unknown as { name: string; enabled: number }[];
    return rows.map((row) => ({ name: row.name, enabled: row.enabled === 1 }));
  }

  /**
   * Replaces the list of what `name` needs (P40), in one transaction: missing entries are made (ensureItem, switched
   * off), a circle is looked for, then the list is written. New needs get origin 'owner', a need that stays keeps
   * its origin and time. Throws NeedsCircleError (the chain in names) and rolls everything back, also the entries it
   * made. A name twice in `needs` counts once.
   */
  setNeedsByName(name: string, needs: readonly string[]): Item {
    return this.inTransaction('set_needs', () => {
      const item = this.ensureItem(name);
      const wanted = [...new Set(needs)];
      const ids = wanted.map((one) => this.ensureItem(one).id);
      this.refuseCircles(item, ids, (id) => (id === item.id ? ids : this.needs(id)));
      const keep = new Set(ids);
      const remove = this.db.prepare('delete from container_needs where item_id = ? and needs_item_id = ?');
      for (const old of this.needs(item.id)) if (!keep.has(old)) remove.run(item.id, old);
      this.insertNeeds(item.id, ids, 'owner');
      return item;
    });
  }

  /** Adds one need (a confirmed suggestion, or by the owner) like setNeedsByName, in one transaction; an existing one stays as it is. */
  addNeedByName(name: string, needs: string, origin: 'owner' | 'suggestion'): void {
    this.inTransaction('add_need', () => {
      const item = this.ensureItem(name);
      const needed = this.ensureItem(needs);
      this.refuseCircles(item, [needed.id], (id) => this.needs(id));
      this.insertNeeds(item.id, [needed.id], origin);
    });
  }

  /** „Stimmt nicht" (P41): makes the entry of the one that needs (switched off) and remembers the refusal by the needed name. */
  refuseSuggestion(name: string, needsName: string): void {
    this.inTransaction('refuse_suggestion', () => {
      const item = this.ensureItem(name);
      this.db
        .prepare('insert or ignore into container_suggestions_refused (item_id, needs_name, refused_at) values (?, ?, ?)')
        .run(item.id, needsName, this.now().toISOString());
    });
  }

  /** The refused suggestions as `${name}\n${needsName}`. */
  refusedPairs(): Set<string> {
    const rows = this.db
      .prepare('select i.ref as name, r.needs_name as needs from container_suggestions_refused r join items i on i.id = r.item_id')
      .all() as unknown as { name: string; needs: string }[];
    return new Set(rows.map((row) => `${row.name}\n${row.needs}`));
  }

  /** Every need as `${name}\n${needsName}`. */
  needPairs(): Set<string> {
    const rows = this.db
      .prepare(`select a.ref as name, b.ref as needs from container_needs n
        join items a on a.id = n.item_id join items b on b.id = n.needs_item_id`)
      .all() as unknown as { name: string; needs: string }[];
    return new Set(rows.map((row) => `${row.name}\n${row.needs}`));
  }

  /** A folder the app set aside (Design 10 Schritt 6); returns the id of the new row. */
  addSetAside(row: { itemId: string; path: string; originalPath: string }): string {
    const id = randomUUID();
    this.db
      .prepare('insert into set_aside (id, item_id, path, original_path, created_at) values (?, ?, ?, ?, ?)')
      .run(id, row.itemId, row.path, row.originalPath, this.now().toISOString());
    return id;
  }

  /** The folders set aside for an entry, oldest first. */
  setAsideOf(itemId: string): SetAsideRow[] {
    return this.setAsideWhere('item_id = ?', itemId);
  }

  /** The folders set aside whose entry was removed (item_id null), oldest first. */
  setAsideOrphans(): SetAsideRow[] {
    return this.setAsideWhere('item_id is null');
  }

  setAsideById(id: string): SetAsideRow | null {
    return this.setAsideWhere('id = ?', id)[0] ?? null;
  }

  /** The measured size (null: unknown); a row that is gone meanwhile is no error. */
  setAsideSize(id: string, bytes: number | null): void {
    this.db.prepare('update set_aside set size_bytes = ? where id = ?').run(bytes, id);
  }

  /** A row that is gone already is no error. */
  removeSetAside(id: string): void {
    this.db.prepare('delete from set_aside where id = ?').run(id);
  }

  /** null: the key docker_seen is missing (the first look after the update). */
  seenNames(): string[] | null {
    const value = this.settingsStore.get(SEEN_KEY);
    return value === null ? null : (JSON.parse(value) as string[]);
  }

  /** Adds the names to docker_seen (the key is made when missing); no name twice, the order of arrival. */
  addSeen(names: readonly string[]): void {
    const seen = this.seenNames() ?? [];
    const known = new Set(seen);
    for (const name of names) {
      if (!known.has(name)) {
        known.add(name);
        seen.push(name);
      }
    }
    this.settingsStore.set(SEEN_KEY, JSON.stringify(seen));
  }

  introShown(): boolean {
    return this.settingsStore.get(INTRO_KEY) !== null;
  }

  setIntroShown(): void {
    this.settingsStore.set(INTRO_KEY, '1');
  }

  /** `work` inside a savepoint (works alone and inside a transaction of the caller); rolled back when it throws. */
  private inTransaction<T>(name: string, work: () => T): T {
    this.db.exec(`savepoint ${name}`);
    let result: T;
    try {
      result = work();
    } catch (err) {
      this.db.exec(`rollback to ${name}`);
      this.db.exec(`release ${name}`);
      throw err;
    }
    this.db.exec(`release ${name}`);
    return result;
  }

  /** NeedsCircleError when `item` needing one of `ids` would close a circle; `needsOf` gives the needs as they would be. */
  private refuseCircles(item: Item, ids: readonly string[], needsOf: (id: string) => readonly string[]): void {
    for (const id of ids) {
      const back = findCircle(needsOf, item.id, id);
      if (back !== null) {
        throw new NeedsCircleError([item.ref, ...back.map((one) => this.items.get(one)?.ref ?? one)]);
      }
    }
  }

  /** New rows of container_needs; a pair that is there keeps its origin and time. */
  private insertNeeds(itemId: string, ids: readonly string[], origin: 'owner' | 'suggestion'): void {
    const insert = this.db.prepare(
      'insert or ignore into container_needs (item_id, needs_item_id, origin, created_at) values (?, ?, ?, ?)',
    );
    const at = this.now().toISOString();
    for (const id of ids) insert.run(itemId, id, origin, at);
  }

  private setAsideWhere(where: string, ...values: string[]): SetAsideRow[] {
    const rows = this.db
      .prepare(`select id, item_id, path, original_path, created_at, size_bytes from set_aside where ${where} order by created_at, rowid`)
      .all(...values) as unknown as SetAsideDbRow[];
    return rows.map((row) => ({
      id: row.id, itemId: row.item_id, path: row.path, originalPath: row.original_path, createdAt: row.created_at,
      sizeBytes: row.size_bytes,
    }));
  }

  private requireSettings(itemId: string): ContainerSettings {
    const current = this.settings(itemId);
    if (current === null) throw new Error(`Unknown container ${itemId}`);
    return current;
  }

  private update(sql: string, value: string | number | null, itemId: string): void {
    const result = this.db.prepare(sql).run(value, itemId);
    if (result.changes === 0) throw new Error(`Unknown container ${itemId}`);
  }
}
