import type { DatabaseSync } from 'node:sqlite';

export interface Account {
  username: string;
  passwordHash: string;
  createdAt: string;
}

export class AccountExistsError extends Error {
  constructor() {
    super('An account already exists');
    this.name = 'AccountExistsError';
  }
}

interface AccountRow {
  username: string;
  password_hash: string;
  created_at: string;
}

export class AccountStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(): Account | null {
    const row = this.db
      .prepare('select username, password_hash, created_at from account where id = 1')
      .get() as AccountRow | undefined;
    if (!row) return null;
    return { username: row.username, passwordHash: row.password_hash, createdAt: row.created_at };
  }

  create(username: string, passwordHash: string): void {
    // "or ignore" turns a taken id = 1 into zero changed rows, which we map
    // deliberately instead of parsing an error message.
    const result = this.db
      .prepare(
        'insert or ignore into account (id, username, password_hash, created_at) values (1, ?, ?, ?)',
      )
      .run(username, passwordHash, new Date().toISOString());
    if (result.changes === 0) throw new AccountExistsError();
  }

  remove(): void {
    this.db.prepare('delete from account where id = 1').run();
  }
}
