import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RCLONE_VERSION } from './version.ts';
import { RcloneClient, RcloneError } from './client.ts';
import { testRcloneBinary } from './test-binary.ts';

// The real rclone against its backend `local`: runs wherever rclone lies, CI and the Windows PC alike.

// A hook has its own time allowance (vitest: 10 s); the describe's timeout covers only the tests. Looking for the
// program may take up to 15 s per candidate on a loaded machine.
const HOOK_TIMEOUT = 60_000;

describe('RcloneClient with the real rclone', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let configFile: string;
  let client: RcloneClient;

  /** The path of `name` below the temp folder as rclone's local backend takes it. */
  function remote(...names: string[]): string {
    return path.join(tmp, ...names).replaceAll('\\', '/');
  }

  beforeAll(() => {
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-rclone-'));
    configFile = path.join(tmp, 'rclone.conf');
    fs.writeFileSync(configFile, '[ziel]\ntype = local\n', { mode: 0o600 });
    client = new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache') });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reports the pinned version', async () => {
    expect(await client.version()).toBe(RCLONE_VERSION);
  });

  it('writes, reads, lists and makes folders', async () => {
    await client.mkdir(configFile, remote('a', 'b'));
    expect(fs.statSync(path.join(tmp, 'a', 'b')).isDirectory()).toBe(true);
    await client.rcat(configFile, remote('a', 'b', 'x.txt'), 'hallo\nzweite Zeile\n');
    expect(fs.readFileSync(path.join(tmp, 'a', 'b', 'x.txt'), 'utf8')).toBe('hallo\nzweite Zeile\n');
    // rcat makes the folders on its way.
    await client.rcat(configFile, remote('neu', 'y.txt'), 'y');
    expect(await client.cat(configFile, remote('a', 'b', 'x.txt'))).toBe('hallo\nzweite Zeile\n');
    expect(await client.lsjson(configFile, remote('a'))).toEqual([{ name: 'b', isDir: true }]);
    expect(await client.lsjson(configFile, remote('a', 'b'))).toEqual([{ name: 'x.txt', isDir: false }]);
    expect(await client.lsjson(configFile, remote('neu'))).toEqual([{ name: 'y.txt', isDir: false }]);
    // An empty folder is no missing one.
    await client.mkdir(configFile, remote('leer'));
    expect(await client.lsjson(configFile, remote('leer'))).toEqual([]);
    // The config file stays as it was.
    expect(fs.readFileSync(configFile, 'utf8')).toBe('[ziel]\ntype = local\n');
  });

  it('tells about of a local folder in numbers', async () => {
    const space = await client.about(configFile);
    for (const value of [space.totalBytes, space.usedBytes, space.freeBytes]) {
      expect(typeof value).toBe('number');
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(space.totalBytes).toBeGreaterThan(0);
  });

  it('answers null for a missing file and a missing folder', async () => {
    // rclone 1.76.0 ends both with exit code 3 ("directory not found"): cat takes a path that is no file for a
    // folder (tried on 30.11.2026, Windows and the same version as the image).
    await client.mkdir(configFile, remote('da'));
    expect(await client.cat(configFile, remote('da', 'fehlt.txt'))).toBeNull();
    expect(await client.cat(configFile, remote('fehlt', 'fehlt.txt'))).toBeNull();
    expect(await client.lsjson(configFile, remote('fehlt'))).toBeNull();
  });

  it('throws for a failure that is no missing path', async () => {
    fs.writeFileSync(configFile, '[anderes]\ntype = local\n');
    const error = await client.cat(configFile, remote('x.txt')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind: 'other' });
    expect((error as RcloneError).detail).toContain('ziel');
  });

  it('obscures a secret that rclone reads back exactly', async () => {
    const obscured = await client.obscure('Geheim-Passwort 42');
    expect(obscured).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(obscured).not.toContain('Geheim');
    const revealed = spawnSync(binary, ['reveal', '--', obscured], { env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: '' }, encoding: 'utf8', windowsHide: true });
    expect(revealed.status, revealed.stderr).toBe(0);
    expect(revealed.stdout.trimEnd()).toBe('Geheim-Passwort 42');
  });

  it('tells a missing program as not_installed', async () => {
    const none = new RcloneClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir: tmp });
    await expect(none.about(configFile)).rejects.toMatchObject({ name: 'RcloneError', kind: 'not_installed' });
  });

  describe('with RCLONE_VERSION=1.76.0 in the environment of the app', () => {
    let before: string | undefined;

    beforeEach(() => {
      before = process.env.RCLONE_VERSION;
      process.env.RCLONE_VERSION = '1.76.0';
    });

    afterEach(() => {
      if (before === undefined) delete process.env.RCLONE_VERSION;
      else process.env.RCLONE_VERSION = before;
    });

    it("works with RCLONE_VERSION=1.76.0 in the parent's environment", async () => {
      const result = await (async () => {
        await client.mkdir(configFile, remote('a'));
        await client.obscure('geheim');
        return client.lsjson(configFile, remote());
      })().catch((e: unknown) => e);
      expect(result instanceof RcloneError ? result.detail : '').not.toContain('Invalid value when setting --version');
      expect(result).toContainEqual({ name: 'a', isDir: true });
    });
  });
});
