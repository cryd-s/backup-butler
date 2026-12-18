import { describe, expect, it } from 'vitest';
import type { RepoAccess } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { timedRestic } from './timed-restic.ts';

// The text window names how long each read at the destination took (the numbers the owner can read out): the facade is
// wrapped, nothing but the name of the call and numbers is ever reported.

const REPO: RepoAccess = { location: '/geheimer/ziel', passwordFile: '/geheim/passwort' };
const ID = 'c'.repeat(64);

/** A stand-in facade with private state, as the real one has: a method called on anything but the object itself fails. */
class StandIn {
  readonly #calls: string[] = [];

  get calls(): string[] {
    return this.#calls;
  }

  async version(): Promise<string> {
    this.#calls.push('version');
    return '0.20.0';
  }

  async repositoryId(repo: RepoAccess): Promise<string> {
    this.#calls.push(`repositoryId ${repo.location}`);
    return 'a'.repeat(64);
  }

  async listStates(_repo: RepoAccess, tags: string[]): Promise<string[]> {
    this.#calls.push(`listStates ${tags.join(',')}`);
    throw new Error('Fatal: wrong password for /geheim/passwort');
  }

  async listDir(_repo: RepoAccess, id: string, treePath: string): Promise<{ found: boolean }> {
    this.#calls.push(`listDir ${id} ${treePath}`);
    return { found: true };
  }

  async walkTree(): Promise<{ stopped: boolean }> {
    return { stopped: false };
  }

  async walkState(): Promise<{ stopped: boolean }> {
    return { stopped: false };
  }

  async restore(): Promise<{ restored: number }> {
    return { restored: 1 };
  }

  dump(): { stream: string } {
    this.#calls.push('dump');
    return { stream: 'dump' };
  }

  dumpZip(): { stream: string } {
    return { stream: 'zip' };
  }

  dumpTar(): { stream: string } {
    return { stream: 'tar' };
  }
}

function wrapped(report: (call: string, ms: number, ok: boolean) => void, clock: { at: number }): { restic: ReadOnlyRestic; inner: StandIn } {
  const inner = new StandIn();
  return { restic: timedRestic(inner as unknown as ReadOnlyRestic, report, () => clock.at), inner };
}

describe('timedRestic', () => {
  it('reports a call that resolved once, with its name, its milliseconds and ok', async () => {
    const reports: [string, number, boolean][] = [];
    const clock = { at: 1_000 };
    const { restic, inner } = wrapped((call, ms, ok) => reports.push([call, ms, ok]), clock);
    const pending = restic.listDir(REPO, ID, '/srv/Fotos', 10);
    clock.at += 1_250;
    expect(await pending).toEqual({ found: true });
    expect(reports).toEqual([['listDir', 1_250, true]]);
    // The same arguments reached the real object.
    expect(inner.calls).toEqual([`listDir ${ID} /srv/Fotos`]);
  });

  it('reports a call that rejected once with ok false, and throws the same error', async () => {
    const reports: [string, number, boolean][] = [];
    const clock = { at: 5 };
    const { restic } = wrapped((call, ms, ok) => reports.push([call, ms, ok]), clock);
    const error = await restic.listStates(REPO, ['kind-folder']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Fatal: wrong password for /geheim/passwort');
    expect(reports).toEqual([['listStates', 0, false]]);
  });

  it('measures every call that returns a promise, and nothing else', async () => {
    const reports: string[] = [];
    const { restic, inner } = wrapped((call) => reports.push(call), { at: 0 });
    await restic.repositoryId(REPO);
    await restic.walkTree(REPO, ID, '/a', () => true);
    await restic.walkState(REPO, ID, () => true);
    await restic.restore(REPO, ID, '/a', [], '/t', 'never', { silenceMs: 1, verifyMs: () => 1 });
    expect(reports).toEqual(['repositoryId', 'walkTree', 'walkState', 'restore']);
    // The streams and the version go through unmeasured.
    reports.length = 0;
    expect(await restic.version()).toBe('0.20.0');
    expect(restic.dump(REPO, ID, '/a', 1)).toEqual({ stream: 'dump' });
    expect(restic.dumpZip(REPO, ID, '/a', '/b', 1)).toEqual({ stream: 'zip' });
    expect(restic.dumpTar(REPO, ID, '/a', '/b', 1)).toEqual({ stream: 'tar' });
    expect(reports).toEqual([]);
    expect(inner.calls).toContain('version');
  });

  it('is not broken by a report that throws', async () => {
    const { restic } = wrapped(() => {
      throw new Error('kaputt');
    }, { at: 0 });
    expect(await restic.repositoryId(REPO)).toBe('a'.repeat(64));
    await expect(restic.listStates(REPO, [])).rejects.toThrow('wrong password');
  });

  it('reports nothing but the name and numbers: no path, no id, no argument, no error text', async () => {
    const reports: unknown[][] = [];
    const { restic } = wrapped((...args) => reports.push(args), { at: 0 });
    await restic.listDir(REPO, ID, '/geheim/ordner', 10);
    await restic.listStates(REPO, ['item-geheim']).catch(() => undefined);
    for (const report of reports) {
      expect(report.map((value) => typeof value)).toEqual(['string', 'number', 'boolean']);
    }
    expect(JSON.stringify(reports)).not.toMatch(/geheim|c{10}/);
  });
});
