import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { runResticForTest, testResticBinary } from '../../server/src/restic/test-binary.ts';
import { openTarget, type OpenDeps } from './open-target.ts';
import { SessionDir } from './session-dir.ts';

// With the real restic: a target in a folder on this PC.

const PASSWORD = 'backup-passwort-1';

let binary: string;
let base: string;
let session: SessionDir;

beforeAll(() => {
  binary = testResticBinary();
}, 60_000);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-open-int-'));
  session = SessionDir.create(base, process.pid);
});

afterEach(() => {
  session.removeSync();
  fs.rmSync(base, { recursive: true, force: true });
});

function deps(): OpenDeps {
  const refuse = async (): Promise<never> => {
    throw new Error('a folder needs no rclone');
  };
  return {
    // As the program does it (core.ts): restic through the read-only facade.
    restic: new ReadOnlyRestic({ binary, cacheDir: path.join(base, 'cache', 'restic') }),
    rclone: { obscure: refuse, lsjson: refuse },
    scanHostKeys: refuse,
    session,
    rcloneOptions: [],
    cacheDir: path.join(base, 'cache'),
  };
}

describe('openTarget with restic', () => {
  it('opens a folder whose path has a space and an umlaut', async () => {
    const target = path.join(base, 'Mein Ziel \u00e4');
    const passwordFile = path.join(base, 'pw');
    fs.writeFileSync(passwordFile, PASSWORD);
    const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(base, 'cache', 'init') };
    const init = runResticForTest(binary, ['init', '--json', `--repo=${target}`], env);
    expect(init.status, init.stderr).toBe(0);
    const config = runResticForTest(binary, ['cat', 'config', '--json', '--no-lock', `--repo=${target}`], env);
    const repoId = (JSON.parse(config.stdout) as { id: string }).id;
    expect(repoId).toMatch(/^[0-9a-f]{64}$/);

    const opened = await openTarget({ kind: 'folder', name: null, path: target, secret: PASSWORD, repoId }, deps());
    expect(opened).toMatchObject({ name: 'Mein Ziel \u00e4', kind: 'local', repoId, firstHostKeys: null });
    expect(opened.localFolder).toBe(await fs.promises.realpath(target));
    expect(fs.readFileSync(opened.access.passwordFile, 'utf8')).toBe(PASSWORD);

    // An empty folder holds no target.
    const empty = path.join(base, 'Leer \u00e4');
    fs.mkdirSync(empty);
    await expect(openTarget({ kind: 'folder', name: null, path: empty, secret: PASSWORD, repoId: null }, deps()))
      .rejects.toMatchObject({ code: 'program_not_a_target' });
    // A wrong password.
    await expect(openTarget({ kind: 'folder', name: null, path: target, secret: 'falsches-passwort', repoId: null }, deps()))
      .rejects.toMatchObject({ code: 'target_wrong_password' });
    expect(fs.readdirSync(session.path).filter((name) => name !== 'pid')).toEqual([opened.id]);
  }, 60_000);
});
