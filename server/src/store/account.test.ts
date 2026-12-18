import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { AccountExistsError, AccountStore } from './account.ts';

describe('AccountStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let store: AccountStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-'));
    db = openDatabase(dir);
    store = new AccountStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('has no account at first', () => {
    expect(store.get()).toBeNull();
  });
  it('stores exactly one account', () => {
    store.create('chef', 'hash-1');
    expect(store.get()).toMatchObject({ username: 'chef', passwordHash: 'hash-1' });
    expect(() => store.create('other', 'hash-2')).toThrow(AccountExistsError);
    expect(store.get()).toMatchObject({ username: 'chef', passwordHash: 'hash-1' });
  });
  it('records the creation time as ISO UTC', () => {
    store.create('chef', 'h');
    const { createdAt } = store.get()!;
    expect(new Date(createdAt).toISOString()).toBe(createdAt);
  });
  it('removes the account', () => {
    store.create('chef', 'h');
    store.remove();
    expect(store.get()).toBeNull();
  });
  it('allows a new account after removal', () => {
    store.create('chef', 'h');
    store.remove();
    store.create('neu', 'h2');
    expect(store.get()).toMatchObject({ username: 'neu' });
  });
});
