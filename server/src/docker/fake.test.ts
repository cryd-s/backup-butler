import { describe, expect, it } from 'vitest';
import { FakeDocker } from './fake.ts';
import { DockerError } from './types.ts';

const OPTIONS = { secrets: [] as string[], timeoutMs: 100_000 };

async function idOf(fake: FakeDocker, name: string): Promise<string> {
  return (await fake.list()).find((container) => container.name === name)!.id;
}

describe('FakeDocker', () => {
  it('lists, describes and tells the access', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db', env: ['A=ub-test-geheim-1'], healthcheck: true, ports: [3306] }], ownName: 'ub' });
    expect(await fake.access()).toEqual({ state: 'ok', apiVersion: '1.43' });
    const list = await fake.list();
    expect(list.map((c) => c.name)).toEqual(['db', 'ub']);
    expect(fake.ownId()).toBe(list[1]!.id);
    const found = await fake.inspect(list[0]!.id);
    expect(found?.description).toMatchObject({ env: ['A=ub-test-geheim-1'], hasHealthcheck: true, health: 'healthy', ports: [3306] });
    expect(JSON.parse(found!.raw)).toMatchObject({ Name: '/db' });
    expect(await fake.inspect('0'.repeat(64))).toBeNull();
    fake.setAccess('too_old', '1.40');
    expect(await fake.access()).toEqual({ state: 'too_old', apiVersion: '1.40' });
  });

  it('throws without an entry on the list of stopped, and stops with one', async () => {
    const entries = new Set<string>();
    const fake = new FakeDocker({ containers: [{ name: 'db' }], stoppedUnits: { has: (_kind, id) => entries.has(id) } });
    const id = await idOf(fake, 'db');
    await expect(fake.stop(id, 10, OPTIONS)).rejects.toThrow('stopped without crash entry');
    expect(fake.stateOf('db')).toBe('running');
    entries.add(id);
    expect(await fake.stop(id, 10, OPTIONS)).toBe('stopped');
    expect(fake.stateOf('db')).toBe('exited');
    expect(await fake.stop(id, 10, OPTIONS)).toBe('was_off');
    expect(await fake.start(id, OPTIONS)).toBe('started');
    expect(await fake.start(id, OPTIONS)).toBe('was_running');
    expect(fake.calls.filter((c) => c.op === 'stop')).toHaveLength(3);
  });

  it('marks a container as ended hard when stop took longer than the wait', async () => {
    const waited: number[] = [];
    const fake = new FakeDocker({ containers: [{ name: 'db' }, { name: 'web' }], sleep: async (ms) => void waited.push(ms) });
    fake.stopTakes('db', 11_000);
    fake.stopTakes('web', 9_000);
    expect(await fake.stop(await idOf(fake, 'db'), 10, OPTIONS)).toBe('stopped');
    expect(await fake.stop(await idOf(fake, 'web'), 10, OPTIONS)).toBe('stopped');
    expect(fake.stateOf('db')).toBe('exited');
    expect(fake.hardKilled).toEqual(['db']);
    expect(waited).toEqual([11_000, 9_000]);
  });

  it('gives a recreated container a new id and answers gone to the old one', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db' }] });
    const old = await idOf(fake, 'db');
    fake.recreate('db');
    expect(await idOf(fake, 'db')).not.toBe(old);
    expect(await fake.stop(old, 10, OPTIONS)).toBe('gone');
    expect(await fake.start(old, OPTIONS)).toBe('gone');
    expect(await fake.inspect(old)).toBeNull();
  });

  it('fails the next calls on order, as often as ordered', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db', state: 'exited' }] });
    const id = await idOf(fake, 'db');
    const error = new DockerError('start', 'refused', 500, 'no');
    fake.failNext('start', error, 2);
    await expect(fake.start(id, OPTIONS)).rejects.toBe(error);
    await expect(fake.start(id, OPTIONS)).rejects.toBe(error);
    expect(await fake.start(id, OPTIONS)).toBe('started');
    fake.failNext('list', 'hang');
    await expect(fake.list()).rejects.toMatchObject({ kind: 'timed_out' });
    expect(await fake.list()).toHaveLength(1);
  });

  it('throws kind own when asked to stop its own container, and while its own is unknown', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db' }], ownName: 'ub' });
    await expect(fake.stop(fake.ownId()!, 10, OPTIONS)).rejects.toMatchObject({ kind: 'own' });
    expect(fake.stateOf('ub')).toBe('running');
    fake.setAccess('own_unknown');
    expect(fake.ownId()).toBeNull();
    await expect(fake.stop(await idOf(fake, 'db'), 10, OPTIONS)).rejects.toMatchObject({ kind: 'own' });
  });

  it('removes, renames, pauses and starts outside', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db' }, { name: 'web', state: 'exited' }, { name: 'old' }] });
    fake.pause('db');
    expect(fake.stateOf('db')).toBe('paused');
    fake.startOutside('web');
    expect(fake.stateOf('web')).toBe('running');
    fake.rename('old', 'new');
    expect(fake.stateOf('old')).toBeUndefined();
    fake.remove('new');
    expect(fake.stateOf('new')).toBeUndefined();
    fake.setHealth('db', 'unhealthy');
    expect((await fake.inspect(await idOf(fake, 'db')))?.description.health).toBe('unhealthy');
  });

  it('answers like an unreachable Docker when the access is no_socket', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'db' }] });
    fake.setAccess('no_socket');
    await expect(fake.list()).rejects.toMatchObject({ kind: 'unreachable', detail: 'ENOENT' });
  });
});

describe('FakeDocker description', () => {
  it('fake describes cmd and networkMode as given', async () => {
    const fake = new FakeDocker({ containers: [{ name: 'app', cmd: ['serve', '--db', 'ub-test-geheim-1'], entrypoint: ['/run.sh'], networkMode: 'container:db' }, { name: 'plain' }] });
    const found = await fake.inspect(await idOf(fake, 'app'));
    expect(found?.description).toMatchObject({ cmd: ['serve', '--db', 'ub-test-geheim-1'], entrypoint: ['/run.sh'], networkMode: 'container:db' });
    expect(JSON.parse(found!.raw)).toMatchObject({ Config: { Cmd: ['serve', '--db', 'ub-test-geheim-1'] }, HostConfig: { NetworkMode: 'container:db' } });
    expect((await fake.inspect(await idOf(fake, 'plain')))?.description).toMatchObject({ cmd: [], entrypoint: [], networkMode: 'bridge' });
  });
});
