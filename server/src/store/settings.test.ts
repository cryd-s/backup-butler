import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { SettingsStore } from './settings.ts';

describe('SettingsStore', () => {
  let dir: string;
  let db: DatabaseSync;
  let settings: SettingsStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-settings-'));
    db = openDatabase(dir);
    settings = new SettingsStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns null for an unknown key', () => { expect(settings.get('a')).toBeNull(); });
  it('overwrites a value', () => {
    settings.set('a', '1'); settings.set('a', '2');
    expect(settings.get('a')).toBe('2');
  });
  it('deletes a value', () => {
    settings.set('a', '1'); settings.delete('a');
    expect(settings.get('a')).toBeNull();
  });
});
