import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { originalPlace } from '../restore/destination.ts';
import { resticPathOf } from './share-link.ts';

// U3 (Design 3.5, QD10, B11): what the real restic stores for an exclusive share of Unraid, the link
// mnt/user/<name> → ../cache/<name>. The paths restic gets come from resticPathOf, as in the run. Under Linux the link is
// a relative symbolic link, as Unraid makes it, and these tests are never skipped: the run at GitHub is the proof of U3.
// Under Windows it is a junction (no rights needed); only a machine that cannot make one skips, with the reason.
// Every assertion about a state carries what restic really stored (`ls --json`, word for word) in its message.

function linkRefused(): string | null {
  if (process.platform !== 'win32') return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-share-int-probe-'));
  try {
    fs.mkdirSync(path.join(dir, 'a'));
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'junction');
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const refused = linkRefused();
const linkIt = refused === null ? it : it.skip;
const why = refused === null ? '' : ` (übersprungen: dieser Rechner legt keinen Verweis an, ${refused})`;

const HOST = 'homeserver';
const restoreOpts = { silenceMs: 60_000, verifyMs: (): number => 60_000 };

/** One node of `restic ls --json`, as restic wrote it. */
interface StoredNode {
  path: string;
  type: string;
}

describe('exclusive shares with the real restic (U3)', { timeout: 120_000 }, () => {
  let binary: string;
  let tmp: string;
  let shares: string;
  let pool: string;
  let repo: RepoAccess;
  let cacheDir: string;
  let restic: ResticClient;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-share-int-')));
    shares = path.join(tmp, 'mnt', 'user');
    pool = path.join(tmp, 'mnt', 'cache');
    fs.mkdirSync(shares, { recursive: true });
    fs.mkdirSync(pool, { recursive: true });
    cacheDir = path.join(tmp, 'restic-cache');
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'test-passwort-123\n', { mode: 0o600 });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    restic = new ResticClient({ binary, cacheDir });
    await restic.init(repo);
  }, 60_000);

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** Unraid's share link of `name` with `files` (relative path → content) on the pool; the written path. */
  function exclusive(name: string, files: Record<string, string>): string {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(pool, name, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const at = path.join(shares, name);
    if (process.platform === 'win32') fs.symlinkSync(path.join(pool, name), at, 'junction');
    else fs.symlinkSync(path.join('..', 'cache', name), at);
    return at;
  }

  /** A state of `written` as the run makes it: restic gets resticPathOf(sharesRoot, written). */
  async function backUp(written: string): Promise<{ id: string; given: string; paths: string[]; nodes: StoredNode[] }> {
    const given = await resticPathOf(shares, written);
    const { snapshotId } = await restic.backup(repo, { paths: [given], excludes: [], tags: ['kind-folder', 'item-i1', 'name-x'], host: HOST });
    const [info] = (await restic.snapshots(repo)).filter((one) => one.id === snapshotId);
    const listed = runResticForTest(
      binary, ['ls', '--json', `--repo=${repo.location}`, snapshotId],
      { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir },
    );
    expect(listed.status, listed.stderr).toBe(0);
    const nodes = listed.stdout.split('\n').filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { struct_type?: string; path?: string; type?: string })
      .filter((one) => one.struct_type === 'node')
      .map((one) => ({ path: one.path!, type: one.type! }));
    return { id: snapshotId, given, paths: info?.paths ?? [], nodes };
  }

  /** What restic stored, for the message of an assertion: the paths of the state and every node with its type. */
  const told = (state: { given: string; paths: string[]; nodes: StoredNode[] }): string =>
    `restic bekam ${JSON.stringify(state.given)}; Stand paths=${JSON.stringify(state.paths)}; gespeichert: `
    + JSON.stringify(state.nodes.map((node) => `${node.type} ${node.path}`));

  const typeAt = (nodes: StoredNode[], at: string): string | undefined => nodes.find((node) => node.path === treePathOf(at))?.type;

  linkIt(`U3 whole share: the state has the real path and both files${why}`, async () => {
    const share = exclusive('exklusiv', { 'Notiz.txt': 'Eine Notiz in einer exklusiven Freigabe.\n', 'Liste.txt': 'Milch\nBrot\n' });
    const real = path.join(pool, 'exklusiv');
    const state = await backUp(share);
    expect(state.given, told(state)).toBe(real);
    expect(state.paths, told(state)).toEqual([real]);
    expect(typeAt(state.nodes, real), told(state)).toBe('dir');
    expect(typeAt(state.nodes, path.join(real, 'Notiz.txt')), told(state)).toBe('file');
    expect(typeAt(state.nodes, path.join(real, 'Liste.txt')), told(state)).toBe('file');
    // Nothing of the written way is in the state: not the link, not user.
    expect(state.nodes.filter((node) => node.path.startsWith(treePathOf(shares))), told(state)).toEqual([]);
  });

  linkIt(`U3 a folder entry below the link: the state has the written path and its files${why}`, async () => {
    const share = exclusive('exklusiv', { 'Ordner/a.txt': 'a', 'Ordner/tief/b.txt': 'b', 'Notiz.txt': 'nicht in diesem Stand' });
    const written = path.join(share, 'Ordner');
    const state = await backUp(written);
    expect(state.given, told(state)).toBe(written);
    expect(state.paths, told(state)).toEqual([written]);
    // The link above it stored as a folder (not as a link of 0 B), its files below the written path.
    expect(typeAt(state.nodes, share), told(state)).toBe('dir');
    expect(typeAt(state.nodes, written), told(state)).toBe('dir');
    expect(typeAt(state.nodes, path.join(written, 'a.txt')), told(state)).toBe('file');
    expect(typeAt(state.nodes, path.join(written, 'tief', 'b.txt')), told(state)).toBe('file');
    expect(typeAt(state.nodes, path.join(share, 'Notiz.txt')), told(state)).toBeUndefined();
    expect(state.nodes.filter((node) => node.type === 'symlink'), told(state)).toEqual([]);
  });

  linkIt(`U3 a container's data folder below the link: the state has the written path and its files${why}`, async () => {
    const appdata = exclusive('appdata', { 'nextcloud/config/config.php': '<?php', 'nextcloud/data/x.txt': 'x', 'mariadb/db.txt': 'nicht hier' });
    const written = path.join(appdata, 'nextcloud');
    const state = await backUp(written);
    expect(state.given, told(state)).toBe(written);
    expect(state.paths, told(state)).toEqual([written]);
    expect(typeAt(state.nodes, appdata), told(state)).toBe('dir');
    expect(typeAt(state.nodes, path.join(written, 'config', 'config.php')), told(state)).toBe('file');
    expect(typeAt(state.nodes, path.join(written, 'data', 'x.txt')), told(state)).toBe('file');
    expect(typeAt(state.nodes, path.join(appdata, 'mariadb')), told(state)).toBeUndefined();
    expect(state.nodes.filter((node) => node.type === 'symlink'), told(state)).toEqual([]);
  });

  linkIt(`restoring the whole share to its old place writes into the pool${why}`, async () => {
    const share = exclusive('exklusiv', { 'Notiz.txt': 'Eine Notiz in einer exklusiven Freigabe.\n', 'Liste.txt': 'Milch\nBrot\n' });
    const real = path.join(pool, 'exklusiv');
    const state = await backUp(share);
    fs.rmSync(path.join(real, 'Notiz.txt'));
    fs.writeFileSync(path.join(real, 'Liste.txt'), 'geändert\n');
    // The old place of the state's real path: the share as written, read and written at the pool (Design 3.6).
    const found = await originalPlace(shares, state.paths[0]!);
    expect(found, told(state)).toEqual({ place: share, exists: true, real });
    const outcome = await restic.restore(
      repo, state.id, treePathOf(state.paths[0]!), [], found.real ?? found.place, 'if-changed', restoreOpts,
    );
    expect(outcome.failedCount, told(state)).toBe(0);
    expect(fs.readFileSync(path.join(real, 'Notiz.txt'), 'utf8')).toBe('Eine Notiz in einer exklusiven Freigabe.\n');
    expect(fs.readFileSync(path.join(real, 'Liste.txt'), 'utf8')).toBe('Milch\nBrot\n');
    // The link is still Unraid's link, and nothing was made beside the pool.
    expect(fs.lstatSync(share).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(share)).toBe(real);
    expect(fs.readdirSync(pool).sort()).toEqual(['exklusiv']);
    expect(fs.readdirSync(shares).sort()).toEqual(['exklusiv']);
    expect(fs.readdirSync(real).sort()).toEqual(['Liste.txt', 'Notiz.txt']);
  });
});
