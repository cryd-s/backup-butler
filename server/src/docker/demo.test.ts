import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../store/db.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { createDemoDocker, DEMO_OWN_NAME, DEMO_SECRET } from './demo.ts';

describe('createDemoDocker', () => {
  let tmp: string;
  let db: DatabaseSync;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demodocker-'));
    db = openDatabase(path.join(tmp, 'config'));
  });
  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('has the five containers, „diese App" is own, paths under the demo appdata', async () => {
    const fake = createDemoDocker(tmp, new StoppedUnitStore(db));
    const list = await fake.list();
    expect(list.map((c) => c.name).sort()).toEqual(['MariaDB', 'Nextcloud', 'Paperless', 'Vaultwarden', DEMO_OWN_NAME].sort());
    expect(list.every((c) => c.state === 'running')).toBe(true);
    expect(list.find((c) => c.id === fake.ownId())?.name).toBe(DEMO_OWN_NAME);
    for (const c of list.filter((x) => x.name !== DEMO_OWN_NAME)) {
      expect(c.mounts.map((m) => m.source)).toEqual([path.join(tmp, 'mnt', 'user', 'appdata', c.name)]);
    }
    const nextcloud = list.find((c) => c.name === 'Nextcloud')!;
    expect((await fake.inspect(nextcloud.id))?.description.env).toContain(`NEXTCLOUD_ADMIN_PASSWORD=${DEMO_SECRET}`);
  });

  it('demo: Nextcloud names MariaDB in MYSQL_HOST', async () => {
    const fake = createDemoDocker(tmp, new StoppedUnitStore(db));
    const env = async (name: string): Promise<string[]> => (await fake.inspect((await fake.list()).find((c) => c.name === name)!.id))!.description.env;
    expect(await env('Nextcloud')).toContain('MYSQL_HOST=MariaDB');
    expect(await env('Paperless')).toContain('PAPERLESS_DBHOST=MariaDB');
  });
});
