import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { SessionStore } from './sessions.ts';

describe('SessionStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let t: Date;
  let store: SessionStore;
  const days = (n: number) => {
    t = new Date(t.getTime() + n * 86_400_000);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-'));
    db = openDatabase(dir);
    t = new Date('2026-12-01T00:00:00Z');
    store = new SessionStore(db, () => t);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a fresh token', () => {
    expect(store.touch(store.create())).toBe(true);
  });

  it('expires after 30 days without use', () => {
    const tok = store.create();
    days(31);
    expect(store.touch(tok)).toBe(false);
  });

  it('extends on use', () => {
    const tok = store.create();
    days(29);
    expect(store.touch(tok)).toBe(true);
    days(29);
    expect(store.touch(tok)).toBe(true);
  });

  it('revokes one and all', () => {
    const a = store.create();
    const b = store.create();
    store.revoke(a);
    expect(store.touch(a)).toBe(false);
    expect(store.touch(b)).toBe(true);
    store.revokeAll();
    expect(store.touch(b)).toBe(false);
  });

  it.each(['', 'abc', '%%%', 'x'.repeat(5000)])('rejects the unknown token %j', (tok) => {
    expect(store.touch(tok)).toBe(false);
  });

  it('never stores the token itself', () => {
    const tok = store.create();
    const rows = db.prepare('select token_hash from sessions').all() as { token_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toContain(tok);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('purges expired sessions', () => {
    store.create();
    store.create();
    days(31);
    store.create();
    expect(store.purgeExpired()).toBe(2);
  });
});
