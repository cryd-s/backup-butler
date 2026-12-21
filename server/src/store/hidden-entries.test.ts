import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './db.ts';
import { DOCKER_HIDDEN_KEY, readHidden, setHidden, unhide, VMS_HIDDEN_KEY } from './hidden-entries.ts';
import { SettingsStore } from './settings.ts';

let dir: string;
let db: ReturnType<typeof openDatabase>;
let settings: SettingsStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-hidden-'));
  db = openDatabase(path.join(dir, 'config'));
  settings = new SettingsStore(db);
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('hidden entries', () => {
  it('a missing value is an empty list', () => {
    expect(readHidden(settings, 'docker')).toEqual([]);
    expect(readHidden(settings, 'vms')).toEqual([]);
  });

  it.each(['{kaputt', '{"a":1}', '"x"', '[1,2]', '["a",2]'])('an unreadable value %s is an empty list', (raw) => {
    settings.set(DOCKER_HIDDEN_KEY, raw);
    expect(readHidden(settings, 'docker')).toEqual([]);
  });

  it('stores unique, sorted names under two separate keys', () => {
    setHidden(settings, 'docker', 'mariadb', true, ['nextcloud', 'mariadb']);
    setHidden(settings, 'docker', 'nextcloud', true, ['nextcloud', 'mariadb']);
    setHidden(settings, 'docker', 'nextcloud', true, ['nextcloud', 'mariadb']);
    expect(settings.get(DOCKER_HIDDEN_KEY)).toBe('["mariadb","nextcloud"]');
    setHidden(settings, 'vms', 'u-1', true, ['u-1']);
    expect(settings.get(VMS_HIDDEN_KEY)).toBe('["u-1"]');
    expect(readHidden(settings, 'docker')).toEqual(['mariadb', 'nextcloud']);
  });

  it('shows an entry again', () => {
    setHidden(settings, 'docker', 'a', true, ['a', 'b']);
    setHidden(settings, 'docker', 'a', false, ['a', 'b']);
    expect(readHidden(settings, 'docker')).toEqual([]);
  });

  it('drops names the server no longer has on every write', () => {
    settings.set(DOCKER_HIDDEN_KEY, '["gone","b"]');
    setHidden(settings, 'docker', 'a', true, ['a', 'b']);
    expect(readHidden(settings, 'docker')).toEqual(['a', 'b']);
  });

  it('unhide removes entries and writes nothing when none is in the list', () => {
    settings.set(VMS_HIDDEN_KEY, '["u-1","u-2"]');
    unhide(settings, 'vms', ['u-2', 'u-9']);
    expect(readHidden(settings, 'vms')).toEqual(['u-1']);
    settings.delete(DOCKER_HIDDEN_KEY);
    unhide(settings, 'docker', ['x']);
    expect(settings.get(DOCKER_HIDDEN_KEY)).toBeNull();
  });
});
