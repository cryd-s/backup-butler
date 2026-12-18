import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostName as hostNameOfRunner } from '../runs/runner.ts';
import {
  CONNECT_HINT_SETTING, ensureInstallId, hostName, INSTALL_ID_SETTING, STATES_HOST_SETTING, statesHostOf,
} from './app-identity.ts';
import { openDatabase } from './db.ts';
import { SettingsStore } from './settings.ts';

describe('app identity (Design 2.6, 2.7)', () => {
  let dir: string;
  let db: DatabaseSync;
  let settings: SettingsStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-app-identity-'));
    db = openDatabase(dir);
    settings = new SettingsStore(db);
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names its settings as the plan does', () => {
    expect([INSTALL_ID_SETTING, STATES_HOST_SETTING, CONNECT_HINT_SETTING]).toEqual(['install_id', 'states_host', 'connect_hint_closed']);
  });

  it('ensureInstallId writes once and gives the same id after', () => {
    let calls = 0;
    const newId = (): string => { calls++; return `id-${calls}`; };
    expect(settings.get(INSTALL_ID_SETTING)).toBeNull();
    expect(ensureInstallId(settings, newId)).toBe('id-1');
    expect(settings.get(INSTALL_ID_SETTING)).toBe('id-1');
    expect(ensureInstallId(settings, newId)).toBe('id-1');
    expect(calls).toBe(1);
    // Over a new connection to the same database, as after a restart.
    expect(ensureInstallId(new SettingsStore(db), newId)).toBe('id-1');
    // Without newId a UUID.
    settings.delete(INSTALL_ID_SETTING);
    const made = ensureInstallId(settings);
    expect(made).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ensureInstallId(settings)).toBe(made);
  });

  it('statesHostOf takes states_host when set, else hostName', () => {
    expect(statesHostOf(settings, 'Mein Server')).toBe('Mein-Server');
    expect(statesHostOf(settings, 'Mein Server')).toBe(hostName('Mein Server'));
    settings.set(STATES_HOST_SETTING, 'Alter-Server');
    expect(statesHostOf(settings, 'Mein Server')).toBe('Alter-Server');
    // Empty counts as not set; a value restic would refuse never reaches it.
    settings.set(STATES_HOST_SETTING, '');
    expect(statesHostOf(settings, 'Mein Server')).toBe('Mein-Server');
    settings.set(STATES_HOST_SETTING, 'alter server');
    expect(statesHostOf(settings, 'Mein Server')).toBe('alter-server');
  });

  it('hostName moved here and runner.ts names the same function', () => {
    expect(hostNameOfRunner).toBe(hostName);
    expect(hostName('Mein Server')).toBe('Mein-Server');
    expect(hostName('-x')).toBe('unraid');
    expect(hostName('')).toBe('unraid');
    expect(hostName('Tower.lan_1')).toBe('Tower.lan_1');
  });
});
