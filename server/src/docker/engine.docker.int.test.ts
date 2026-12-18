import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCKER_LIMITS } from '../limits.ts';
import { chooseVersion, createEngine, type DockerEngine } from './engine.ts';
import { testDocker } from './test-docker.ts';
import { DockerError } from './types.ts';

// Only in CI (job `test` in .github/workflows/ci.yml, step `bash ci/docker-test.sh`); skipped where UB_TEST_DOCKER is
// not set. The own container is given from outside: these tests do not run inside a container.

const docker = testDocker('ub-e4-engine');
/** An id of no container: the own container of these tests. */
const OWN_ID = 'f'.repeat(64);
const LOOP = ['sh', '-c', 'while true; do sleep 1; done'];

describe.skipIf(docker === null)('the engine against the Docker of the runner', { timeout: 90_000 }, () => {
  const real = docker!;
  let dir: string;
  let engine: DockerEngine;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'ub-docker-'));
    engine = createEngine({ socketPath: real.socketPath, limits: DOCKER_LIMITS, findOwn: async () => OWN_ID });
    expect((await engine.access()).state).toBe('ok');
  });

  afterEach(async () => {
    await real.removeAll();
    await real.cleanDir(dir);
  });

  const inspectState = async (id: string) => (await engine.inspect(id))?.description.state;

  it('pings and chooses a version between 1.41 and 1.47', async () => {
    const answer = await engine.access();
    expect(answer.state).toBe('ok');
    expect(answer.apiVersion).toMatch(/^1\.\d+$/);
    const chosen = chooseVersion(answer.apiVersion!);
    expect('version' in chosen).toBe(true);
    const [major, minor] = (chosen as { version: string }).version.split('.').map(Number);
    expect(major).toBe(1);
    expect(minor).toBeGreaterThanOrEqual(41);
    expect(minor).toBeLessThanOrEqual(47);
    expect(engine.ownId()).toBe(OWN_ID);
  });

  it('lists a test container with name, state, mounts; inspect has env and health', async () => {
    const id = await real.run('liste', ['-e', 'DB_HOST=mariadb', '-v', `${dir}:/data`, '--label', 'ub.test=1'], ['sleep', '300']);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const entry = (await engine.list()).find((container) => container.id === id);
    expect(entry).toBeDefined();
    expect(entry!.name).toBe('ub-e4-engine-liste');
    expect(entry!.state).toBe('running');
    expect(entry!.labels['ub.test']).toBe('1');
    expect(entry!.mounts.some((mount) => mount.destination === '/data' && mount.type === 'bind' && mount.rw)).toBe(true);
    const described = await engine.inspect(id);
    expect(described).not.toBeNull();
    expect(described!.description.env).toContain('DB_HOST=mariadb');
    expect(described!.description.health).toBe('none');
    expect(described!.description.hasHealthcheck).toBe(false);
    expect(described!.description.image).toContain('alpine');
    expect(JSON.parse(described!.raw).Id).toBe(id);
  });

  it('stops a container with --init quickly (stopped)', async () => {
    const id = await real.run('init', ['--init'], ['sleep', '300']);
    const started = Date.now();
    expect(await engine.stop(id, 20, { secrets: [], timeoutMs: 60_000 })).toBe('stopped');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await inspectState(id)).toBe('exited');
  });

  it('stops a container without --init after the wait (answers after more than waitSeconds)', async () => {
    const id = await real.run('ohne-init', [], LOOP);
    const started = Date.now();
    expect(await engine.stop(id, 2, { secrets: [], timeoutMs: 60_000 })).toBe('stopped');
    expect(Date.now() - started).toBeGreaterThan(2_000);
    expect(await inspectState(id)).toBe('exited');
  });

  it('starts it again (started), a second start is was_running', async () => {
    const id = await real.run('start', ['--init'], ['sleep', '300']);
    expect(await engine.stop(id, 20, { secrets: [], timeoutMs: 60_000 })).toBe('stopped');
    expect(await engine.stop(id, 20, { secrets: [], timeoutMs: 60_000 })).toBe('was_off');
    expect(await engine.start(id, { secrets: [], timeoutMs: 60_000 })).toBe('started');
    expect(await inspectState(id)).toBe('running');
    expect(await engine.start(id, { secrets: [], timeoutMs: 60_000 })).toBe('was_running');
  });

  it('a container with --health-cmd becomes healthy', async () => {
    const id = await real.run('gesund', ['--health-cmd', 'true', '--health-interval', '1s', '--init'], ['sleep', '300']);
    let health = '';
    for (let i = 0; i < 40 && health !== 'healthy'; i++) {
      const described = await engine.inspect(id);
      expect(described!.description.hasHealthcheck).toBe(true);
      health = described!.description.health;
      if (health !== 'healthy') await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    expect(health).toBe('healthy');
  });

  it('a paused container lists as paused', async () => {
    const id = await real.run('pause', ['--init'], ['sleep', '300']);
    await real.docker(['pause', id]);
    const entry = (await engine.list()).find((container) => container.id === id);
    expect(entry?.state).toBe('paused');
    expect(await inspectState(id)).toBe('paused');
  });

  it('stop of the given own id is refused before any request', async () => {
    const id = await real.run('eigen', ['--init'], ['sleep', '300']);
    await expect(engine.stop(OWN_ID, 5, { secrets: [], timeoutMs: 10_000 })).rejects.toMatchObject({ kind: 'own' });
    // A short id or a name cannot be told from the own one: refused as well, and the container goes on running.
    await expect(engine.stop(id.slice(0, 12), 5, { secrets: [], timeoutMs: 10_000 })).rejects.toMatchObject({ kind: 'own' });
    await expect(engine.stop('ub-e4-engine-eigen', 5, { secrets: [], timeoutMs: 10_000 })).rejects.toMatchObject({ kind: 'own' });
    expect(await inspectState(id)).toBe('running');
    // No request is made: with no Docker behind the socket, the answer is still `own`, not `unreachable`.
    const nowhere = createEngine({ socketPath: path.join(dir, 'none.sock'), limits: DOCKER_LIMITS, findOwn: async () => OWN_ID });
    await expect(nowhere.stop(OWN_ID, 5, { secrets: [], timeoutMs: 10_000 })).rejects.toBeInstanceOf(DockerError);
    await expect(nowhere.stop(OWN_ID, 5, { secrets: [], timeoutMs: 10_000 })).rejects.toMatchObject({ kind: 'own' });
  });

  it('a removed container is gone for stop and start', async () => {
    const id = await real.run('weg', ['--init'], ['sleep', '300']);
    await real.docker(['rm', '-f', id]);
    expect(await engine.stop(id, 5, { secrets: [], timeoutMs: 30_000 })).toBe('gone');
    expect(await engine.start(id, { secrets: [], timeoutMs: 30_000 })).toBe('gone');
    expect(await engine.inspect(id)).toBeNull();
  });
});
