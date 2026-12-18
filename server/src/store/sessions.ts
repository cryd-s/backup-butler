import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class SessionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  create(): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const stamp = now.toISOString();
    const expires = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    this.db
      .prepare('insert into sessions (token_hash, created_at, last_seen_at, expires_at) values (?, ?, ?, ?)')
      .run(hashToken(token), stamp, stamp, expires);
    return token;
  }

  touch(token: string): boolean {
    const hash = hashToken(token);
    const now = this.now();
    const stamp = now.toISOString();
    const expires = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const result = this.db
      .prepare('update sessions set last_seen_at = ?, expires_at = ? where token_hash = ? and expires_at > ?')
      .run(stamp, expires, hash, stamp);
    if (Number(result.changes) > 0) return true;
    this.db.prepare('delete from sessions where token_hash = ? and expires_at <= ?').run(hash, stamp);
    return false;
  }

  revoke(token: string): void {
    this.db.prepare('delete from sessions where token_hash = ?').run(hashToken(token));
  }

  revokeAll(): void {
    this.db.prepare('delete from sessions').run();
  }

  purgeExpired(): number {
    const result = this.db.prepare('delete from sessions where expires_at <= ?').run(this.now().toISOString());
    return Number(result.changes);
  }
}
