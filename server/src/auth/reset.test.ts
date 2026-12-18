import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountStore } from '../store/account.ts';
import { openDatabase } from '../store/db.ts';
import { SessionStore } from '../store/sessions.ts';
import { SettingsStore } from '../store/settings.ts';
import { applyLoginReset } from './reset.ts';

describe('applyLoginReset', () => {
  let dir: string;
  let db: DatabaseSync;
  let accounts: AccountStore;
  let sessions: SessionStore;
  let deps: { accounts: AccountStore; sessions: SessionStore; settings: SettingsStore };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-reset-'));
    db = openDatabase(dir);
    accounts = new AccountStore(db);
    sessions = new SessionStore(db);
    deps = { accounts, sessions, settings: new SettingsStore(db) };
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does nothing without the variable', () => {
    accounts.create('chef', 'h');
    expect(applyLoginReset(null, deps)).toBe('unchanged');
    expect(accounts.get()).not.toBeNull();
  });
  it('removes account and sessions once per value', () => {
    accounts.create('chef', 'h'); const tok = sessions.create();
    expect(applyLoginReset('1', deps)).toBe('reset');
    expect(accounts.get()).toBeNull(); expect(sessions.touch(tok)).toBe(false);
    accounts.create('chef', 'h2');
    expect(applyLoginReset('1', deps)).toBe('unchanged');
    expect(accounts.get()).not.toBeNull();
  });
  it('resets again after the variable was removed in between', () => {
    applyLoginReset('1', deps); accounts.create('chef', 'h');
    applyLoginReset(null, deps);
    expect(applyLoginReset('1', deps)).toBe('reset'); expect(accounts.get()).toBeNull();
  });
  it('resets again for a different value', () => {
    applyLoginReset('1', deps); accounts.create('chef', 'h');
    expect(applyLoginReset('2', deps)).toBe('reset');
  });
});
