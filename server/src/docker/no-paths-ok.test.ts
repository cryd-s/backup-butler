import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../store/db.ts';
import { SettingsStore } from '../store/settings.ts';
import { NO_PATHS_OK_KEY, readNoPathsOk, setNoPathsOk } from './no-paths-ok.ts';

let dir: string;
let db: ReturnType<typeof openDatabase>;
let settings: SettingsStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-nopaths-'));
  db = openDatabase(path.join(dir, 'config'));
  settings = new SettingsStore(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('no paths confirmed', () => {
  it('a missing value is an empty list', () => {
    expect(readNoPathsOk(settings)).toEqual([]);
  });

  it.each(['{kaputt', '{"a":1}', '"x"', '[1,2]', '["a",2]'])('an unreadable value %s is an empty list', (raw) => {
    settings.set(NO_PATHS_OK_KEY, raw);
    expect(readNoPathsOk(settings)).toEqual([]);
  });

  it('stores unique, sorted ids', () => {
    setNoPathsOk(settings, 'b', true, ['a', 'b', 'c']);
    setNoPathsOk(settings, 'a', true, ['a', 'b', 'c']);
    setNoPathsOk(settings, 'a', true, ['a', 'b', 'c']);
    expect(settings.get(NO_PATHS_OK_KEY)).toBe('["a","b"]');
  });

  it('takes a confirmation back', () => {
    setNoPathsOk(settings, 'a', true, ['a', 'b']);
    setNoPathsOk(settings, 'a', false, ['a', 'b']);
    expect(readNoPathsOk(settings)).toEqual([]);
  });

  it('drops ids that are no item of the Docker area any more on every write', () => {
    settings.set(NO_PATHS_OK_KEY, '["gone","b"]');
    setNoPathsOk(settings, 'a', true, ['a', 'b']);
    expect(readNoPathsOk(settings)).toEqual(['a', 'b']);
  });
});
