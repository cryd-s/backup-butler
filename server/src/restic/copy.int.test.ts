import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, ResticError, type BackupRequest, type RepoAccess } from './client.ts';
import type { CopyProgress } from './parse.ts';
import { leaveExclusiveLock, testResticBinary, waitForLock } from './test-binary.ts';

const MIB = 1024 * 1024;
const PASSWORD = 'ub-test-kopie-geheim';

/** `mib` files of 1 MiB random data below `dir`: restic can neither compress nor deduplicate them. */
function randomFiles(dir: string, mib: number): void {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < mib; i++) fs.writeFileSync(path.join(dir, `zufall-${i}.bin`), crypto.randomBytes(MIB));
}

describe('ResticClient.copy', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let content: string;
  let passwordFile: string;
  let wrongFile: string;
  let a: RepoAccess;
  let b: RepoAccess;
  let c: RepoAccess;
  let client: ResticClient;

  function request(change: Partial<BackupRequest> = {}): BackupRequest {
    return { paths: [content], excludes: [], tags: ['kind-docker', 'item-x', 'name-x'], host: 'homeserver', ...change };
  }

  /** Backs up the current content of `content` into A and returns the full id of the state. */
  async function backupIntoA(change: Partial<BackupRequest> = {}): Promise<string> {
    return (await client.backup(a, request(change))).snapshotId;
  }

  /**
   * `count` states in A, each adding 1 MiB of random data, so that each one lies in a pack of its own
   * (restic copy reports its progress per pack).
   */
  async function manyStatesInA(count: number): Promise<string[]> {
    const ids: string[] = [];
    fs.mkdirSync(content, { recursive: true });
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(content, `zufall-${i}.bin`), crypto.randomBytes(MIB));
      ids.push(await backupIntoA());
    }
    return ids;
  }

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-copy-'));
    cacheDir = path.join(tmp, 'cache');
    content = path.join(tmp, 'inhalt');
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
    wrongFile = path.join(tmp, 'falsch');
    fs.writeFileSync(wrongFile, 'ub-test-falsch-9\n', { mode: 0o600 });
    a = { location: path.join(tmp, 'ziel-a'), passwordFile };
    b = { location: path.join(tmp, 'ziel-b'), passwordFile };
    c = { location: path.join(tmp, 'ziel-c'), passwordFile };
    client = new ResticClient({ binary, cacheDir });
    await client.init(a);
    await client.init(b, undefined, { chunkerFrom: a });
    await client.init(c);
  }, 60_000);

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('K1: B has the polynomial of A, C another', async () => {
    const pa = (await client.repositoryConfig(a)).chunkerPolynomial;
    const pb = (await client.repositoryConfig(b)).chunkerPolynomial;
    const pc = (await client.repositoryConfig(c)).chunkerPolynomial;
    expect(pa).toMatch(/^[0-9a-f]+$/);
    expect(pb).toBe(pa);
    expect(pc).not.toBe(pa);
  });

  it('K2: a copy keeps time, tree, paths, host, tags and summary, and sets original', async () => {
    randomFiles(content, 1);
    const id = await backupIntoA();
    const outcome = await client.copy(b, a, [id]);
    expect(outcome.saved).toHaveLength(1);
    expect(outcome.saved[0]?.sourceId8).toBe(id.slice(0, 8));
    const [original] = await client.listStates(a, ['item-x']);
    const copies = await client.listStates(b, ['item-x']);
    expect(copies).toHaveLength(1);
    const [copy] = copies;
    expect(original?.summary).not.toBeNull();
    expect(copy?.time).toBe(original?.time);
    expect(copy?.tree).toBe(original?.tree);
    expect(copy?.paths).toEqual(original?.paths);
    expect(copy?.host).toBe('homeserver');
    expect(copy?.tags).toEqual(['kind-docker', 'item-x', 'name-x']);
    expect(copy?.summary).toEqual(original?.summary);
    expect(copy?.original).toBe(id);
    expect(copy?.id).not.toBe(id);
    expect(copy?.id.startsWith(outcome.saved[0]?.id8 ?? 'x')).toBe(true);
  });

  it('K3: a second copy of the same state stores nothing', async () => {
    randomFiles(content, 1);
    const id = await backupIntoA();
    expect((await client.copy(b, a, [id])).saved).toHaveLength(1);
    const again = await client.copy(b, a, [id]);
    expect(again.saved).toEqual([]);
    expect(await client.listStates(b, ['item-x'])).toHaveLength(1);
  });

  it('K8: two ids in one call: both stored', async () => {
    randomFiles(content, 1);
    const first = await backupIntoA();
    fs.writeFileSync(path.join(content, 'neu.bin'), crypto.randomBytes(64 * 1024));
    const second = await backupIntoA();
    expect(second).not.toBe(first);
    const outcome = await client.copy(b, a, [first, second]);
    expect(outcome.saved).toHaveLength(2);
    expect(await client.listStates(b, ['item-x'])).toHaveLength(2);
  });

  describe('with limited upload', { timeout: 60_000 }, () => {
    it('K4: during a copy both targets hold a lock', async () => {
      const ids = await manyStatesInA(3);
      let finished = false;
      const running = client.copy({ ...b, limitUploadKib: 500 }, a, ids).finally(() => {
        finished = true;
      });
      try {
        await waitForLock(path.join(b.location, 'locks'), 30_000);
        await waitForLock(path.join(a.location, 'locks'), 30_000);
        // The copy must still be running, or the locks seen above came from an ended copy.
        expect(finished).toBe(false);
      } finally {
        // Let it end by itself: the limit makes it take a few seconds.
        await running;
      }
      expect(finished).toBe(true);
    });

    it('K5: progress lines arrive, with packsDone within packsTotal and the last at 100 %', async () => {
      const ids = await manyStatesInA(6);
      const seen: CopyProgress[] = [];
      const outcome = await client.copy({ ...b, limitUploadKib: 1000 }, a, ids, (p) => seen.push(p));
      expect(outcome.saved).toHaveLength(ids.length);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      // restic 0.20 reports per state and reads a local source within a moment: each report counts the packs of
      // that state (it does not grow across states) and the last one stands at 100 %.
      for (const p of seen) {
        expect(p.packsTotal).toBeGreaterThan(0);
        expect(p.packsDone).toBeGreaterThan(0);
        expect(p.packsDone).toBeLessThanOrEqual(p.packsTotal);
      }
      expect(seen[seen.length - 1]!.percent).toBe(1);
    });

    it('K6: an abort in the middle leaves no state; after unlock the next copy stores it; prune frees the rest', async () => {
      const ids = await manyStatesInA(6);
      const slow = { ...b, limitUploadKib: 700 };
      const controller = new AbortController();
      let aborted = false;
      let lastPercent = 0;
      const first = client
        .copy(
          slow,
          a,
          ids,
          (p) => {
            lastPercent = p.percent;
            // restic reads a local source within a moment and reports 100 % at once; the upload limit keeps
            // the copy running for seconds after that, so the first report is "in the middle".
            if (!aborted) {
              aborted = true;
              controller.abort();
            }
          },
          controller.signal,
        )
        .then(
          () => null,
          (err: unknown) => err,
        );
      const err = await first;
      // If the copy ended before the abort, the test proves nothing: fail loudly.
      expect(err, `the copy ended before the abort (last percent ${lastPercent})`).toBeInstanceOf(ResticError);
      expect(aborted).toBe(true);
      expect(err).toMatchObject({ command: 'copy', kind: 'cancelled' });
      expect(await client.listStates(b, ['item-x'])).toEqual([]);

      await client.unlock(b);
      const second = await client.copy(slow, a, ids);
      expect(second.saved).toHaveLength(ids.length);
      expect(await client.listStates(b, ['item-x'])).toHaveLength(ids.length);
      await expect(client.prune(b, { maxRepackMiB: 0, maxUnusedPercent: 5 })).resolves.toBeDefined();
    });
  });

  it('K7: a missing source or destination is repo_missing; a wrong password of the source is wrong_password', async () => {
    randomFiles(content, 1);
    const id = await backupIntoA();
    const missing = { ...c, location: path.join(tmp, 'gibt-es-nicht') };
    await expect(client.copy(b, missing, [id])).rejects.toMatchObject({ command: 'copy', kind: 'repo_missing', exitCode: 10 });
    await expect(client.copy(missing, a, [id])).rejects.toMatchObject({ command: 'copy', kind: 'repo_missing', exitCode: 10 });
    await expect(client.copy(b, { ...a, passwordFile: wrongFile }, [id])).rejects.toMatchObject({
      command: 'copy',
      kind: 'wrong_password',
      exitCode: 12,
    });
  });

  it('stateSize of a state is above 0 and not above usedBytes of A', async () => {
    randomFiles(content, 2);
    const id = await backupIntoA();
    const size = await client.stateSize(a, id);
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(await client.usedBytes(a));
  });

  it('repositoryConfig reads without a lock while an exclusive lock lies there', async () => {
    const polynomial = (await client.repositoryConfig(a)).chunkerPolynomial;
    await leaveExclusiveLock(binary, a.location, a.passwordFile, cacheDir);
    const locks = path.join(a.location, 'locks');
    const before = fs.readdirSync(locks);
    expect(before).toHaveLength(1);
    await expect(client.repositoryConfig(a)).resolves.toMatchObject({ chunkerPolynomial: polynomial });
    expect(fs.readdirSync(locks)).toEqual(before);
  });
});

