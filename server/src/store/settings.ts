import type { DatabaseSync } from 'node:sqlite';

export class SettingsStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(key: string): string | null {
    const row = this.db.prepare('select value from settings where key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  set(key: string, value: string): void {
    this.db
      .prepare('insert into settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value')
      .run(key, value);
  }

  delete(key: string): void {
    this.db.prepare('delete from settings where key = ?').run(key);
  }
}
