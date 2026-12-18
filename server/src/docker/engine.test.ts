import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCKER_LIMITS, type DockerLimits } from '../limits.ts';
import { accessStateOfError, chooseVersion, createEngine, descriptionOf, type DockerEngine } from './engine.ts';
import { DockerError } from './types.ts';

const OWN_ID = 'a'.repeat(64);
const ID = 'b'.repeat(64);
const WINDOWS = process.platform === 'win32';

interface Reply { status: number; body?: unknown; headers?: Record<string, string>; hang?: boolean }
type Route = Reply | ((req: http.IncomingMessage) => Reply);

class TestServer {
  readonly requests: { method: string; url: string }[] = [];
  routes = new Map<string, Route>();
  readonly server = http.createServer((req, res) => {
    this.requests.push({ method: req.method ?? '', url: req.url ?? '' });
    const key = `${req.method} ${(req.url ?? '').replace(/^\/v\d+\.\d+/, '').split('?')[0]}`;
    const route = this.routes.get(key);
    if (route === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"page not found"}');
      return;
    }
    const reply = typeof route === 'function' ? route(req) : route;
    if (reply.hang) return;
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
  });
  readonly socketPath: string;

  constructor(dir: string) {
    this.socketPath = WINDOWS ? `\\\\.\\pipe\\ub-docker-test-${randomBytes(6).toString('hex')}` : path.join(dir, 'docker.sock');
  }
  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(this.socketPath, resolve));
  }
  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

function listEntry(id: string, names: string[], state = 'running'): Record<string, unknown> {
  return { Id: id, Names: names, Image: 'nextcloud:latest', State: state, Labels: { a: 'b' }, Ports: [{ PrivatePort: 80, Type: 'tcp' }, { PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }],
    Mounts: [{ Type: 'bind', Source: '/mnt/user/appdata/x', Destination: '/data', RW: true }] };
}

let dir: string;
let server: TestServer;
let logs: string[];
let own: string | null;

const limits = (patch: Partial<DockerLimits> = {}): DockerLimits => ({ ...DOCKER_LIMITS, ...patch });
const engineWith = (patch: Partial<DockerLimits> = {}, socketPath = server.socketPath): DockerEngine =>
  createEngine({ socketPath, limits: limits(patch), findOwn: async () => own, log: (line) => logs.push(line) });

function serve(apiVersion: string, entries: Record<string, unknown>[] = [listEntry(OWN_ID, ['/ub']), listEntry(ID, ['/nextcloud'])]) {
  server.routes.set('GET /_ping', { status: 200, body: 'OK', headers: { 'api-version': apiVersion } });
  server.routes.set('GET /version', { status: 200, body: { ApiVersion: apiVersion } });
  server.routes.set('GET /containers/json', { status: 200, body: entries });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ub-docker-'));
  server = new TestServer(dir);
  await server.listen();
  logs = [];
  own = OWN_ID;
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

describe('chooseVersion', () => {
  it('takes min(service, 1.47) and is too_old below 1.41', () => {
    expect(chooseVersion('1.43')).toEqual({ version: '1.43' });
    expect(chooseVersion('1.54')).toEqual({ version: '1.47' });
    expect(chooseVersion('1.41')).toEqual({ version: '1.41' });
    expect(chooseVersion('1.40')).toEqual({ state: 'too_old' });
    expect(chooseVersion('nonsense')).toEqual({ state: 'too_old' });
  });
});

describe('access', () => {
  it('chooses v1.43 when the service offers 1.43', async () => {
    serve('1.43');
    const engine = engineWith();
    expect(await engine.access()).toEqual({ state: 'ok', apiVersion: '1.43' });
    expect(engine.ownId()).toBe(OWN_ID);
    await engine.list();
    expect(server.requests.at(-1)).toEqual({ method: 'GET', url: '/v1.43/containers/json?all=1' });
  });

  it('caps at v1.47 when the service offers 1.54', async () => {
    serve('1.54');
    const engine = engineWith();
    expect(await engine.access()).toEqual({ state: 'ok', apiVersion: '1.54' });
    expect(server.requests.some((r) => r.url === '/v1.47/version')).toBe(true);
  });

  it('is too_old below 1.41', async () => {
    serve('1.40');
    expect(await engineWith().access()).toEqual({ state: 'too_old', apiVersion: '1.40' });
  });

  it('is api_unsupported when the service answers 400 to the chosen version', async () => {
    serve('1.54');
    server.routes.set('GET /version', { status: 400, body: { message: 'client version 1.47 is too old' } });
    expect(await engineWith().access()).toEqual({ state: 'api_unsupported', apiVersion: '1.54' });
  });

  it('is no_socket on ENOENT', async () => {
    const engine = engineWith({}, path.join(dir, WINDOWS ? 'x' : 'missing.sock'));
    expect(await engine.access()).toEqual({ state: 'no_socket', apiVersion: null });
  });

  it('is unreachable when Docker does not answer within the limit', async () => {
    server.routes.set('GET /_ping', { status: 200, hang: true });
    expect(await engineWith({ requestMs: 50 }).access()).toEqual({ state: 'unreachable', apiVersion: null });
  });

  it.skipIf(WINDOWS)('is unreachable on ECONNREFUSED (a socket file nobody listens on)', async () => {
    const file = path.join(dir, 'dead.sock');
    await writeFile(file, '');
    expect((await engineWith({}, file).access()).state).toBe('unreachable');
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)('is no_access on EACCES', async () => {
    await chmod(server.socketPath, 0o000);
    expect((await engineWith().access()).state).toBe('no_access');
    await chmod(server.socketPath, 0o600);
  });

  it('maps the errors of a call to the states (also where the system cannot make them)', () => {
    expect(accessStateOfError(new DockerError('ping', 'unreachable', null, 'ENOENT'))).toBe('no_socket');
    expect(accessStateOfError(new DockerError('ping', 'unreachable', null, 'EACCES'))).toBe('no_access');
    expect(accessStateOfError(new DockerError('ping', 'unreachable', null, 'ECONNREFUSED'))).toBe('unreachable');
    expect(accessStateOfError(new DockerError('ping', 'timed_out'))).toBe('unreachable');
    expect(accessStateOfError(new DockerError('version', 'refused', 400))).toBe('api_unsupported');
    expect(accessStateOfError(new DockerError('version', 'refused', 500))).toBe('unreachable');
    expect(accessStateOfError(new Error('x'))).toBe('unreachable');
  });

  it('is own_unknown when findOwn finds none', async () => {
    serve('1.43');
    own = null;
    const engine = engineWith();
    expect(await engine.access()).toEqual({ state: 'own_unknown', apiVersion: '1.43' });
    expect(engine.ownId()).toBeNull();
  });

  it('tells the log once when the state turns to own_unknown, and again after it was ok in between (I4)', async () => {
    serve('1.43');
    own = null;
    const engine = createEngine({
      socketPath: server.socketPath, limits: limits(), findOwn: async () => own,
      explainOwn: async (ids) => `gesucht unter ${ids.length}`, log: (line) => logs.push(line),
    });
    await engine.access();
    await engine.access();
    expect(logs.filter((line) => line === 'gesucht unter 2')).toHaveLength(1);
    own = OWN_ID;
    expect((await engine.access()).state).toBe('ok');
    own = null;
    await engine.access();
    expect(logs.filter((line) => line === 'gesucht unter 2')).toHaveLength(2);
  });

  it('hands findOwn the ids of the list', async () => {
    serve('1.43');
    let seen: readonly string[] = [];
    const engine = createEngine({ socketPath: server.socketPath, limits: limits(), findOwn: async (ids) => ((seen = ids), OWN_ID) });
    await engine.access();
    expect(seen).toEqual([OWN_ID, ID]);
  });

  it('never throws, also for an aborted signal', async () => {
    serve('1.43');
    const abort = new AbortController();
    abort.abort(new Error('stop'));
    expect((await engineWith().access(abort.signal)).state).toBe('unreachable');
  });
});

describe('stop and start', () => {
  const opts = { secrets: [] as string[], timeoutMs: 1000 };

  it('maps stop 204/304/404 to stopped/was_off/gone', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    for (const [status, result] of [[204, 'stopped'], [304, 'was_off'], [404, 'gone']] as const) {
      server.routes.set('POST /containers/' + ID + '/stop', { status });
      expect(await engine.stop(ID, 10, opts)).toBe(result);
    }
    expect(server.requests.at(-1)).toEqual({ method: 'POST', url: `/v1.43/containers/${ID}/stop?t=10` });
  });

  it('maps start 204/304/404 to started/was_running/gone', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    for (const [status, result] of [[204, 'started'], [304, 'was_running'], [404, 'gone']] as const) {
      server.routes.set('POST /containers/' + ID + '/start', { status });
      expect(await engine.start(ID, opts)).toBe(result);
    }
  });

  it('refuses to stop its own container', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    await expect(engine.stop(OWN_ID, 10, opts)).rejects.toMatchObject({ kind: 'own' });
    expect(server.requests.filter((r) => r.url.includes('/stop'))).toHaveLength(0);
  });

  it('refuses to stop by a name or a short id, which Docker would take in place of the id', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    for (const notAFullId of ['unraid-backup', OWN_ID.slice(0, 12), ID.slice(0, 12), ID.toUpperCase(), '', ID + '/../' + OWN_ID]) {
      await expect(engine.stop(notAFullId, 10, opts)).rejects.toMatchObject({ kind: 'own' });
    }
    expect(server.requests.filter((r) => r.url.includes('/stop'))).toHaveLength(0);
  });

  it('refuses to stop anything while its own container is unknown', async () => {
    serve('1.43');
    own = null;
    const engine = engineWith();
    await engine.access();
    await expect(engine.stop(ID, 10, opts)).rejects.toMatchObject({ kind: 'own' });
    await expect(engineWith().stop(ID, 10, opts)).rejects.toMatchObject({ kind: 'own' });
    expect(server.requests.filter((r) => r.url.includes('/stop'))).toHaveLength(0);
  });

  it('redacts environment values from a Docker message', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    server.routes.set('POST /containers/' + ID + '/start', { status: 500, body: { message: 'port in use by ub-test-geheim-1' } });
    const error = await engine.start(ID, { secrets: ['ub-test-geheim-1'], timeoutMs: 1000 }).catch((err: unknown) => err);
    expect(error).toMatchObject({ kind: 'refused', status: 500, detail: 'port in use by ***' });
    expect((error as Error).message).not.toContain('ub-test-geheim-1');
    expect((error as Error).message).not.toContain('port in use');
    expect(logs.join('\n')).not.toContain('port in use');
    expect(logs.join('\n')).not.toContain('ub-test-geheim-1');
  });

  it('gives a stop that hangs the limit of the caller, never a signal', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    server.routes.set('POST /containers/' + ID + '/stop', { status: 204, hang: true });
    await expect(engine.stop(ID, 10, { secrets: [], timeoutMs: 50 })).rejects.toMatchObject({ kind: 'timed_out' });
  });

  it('reports a Docker that went away as unreachable', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    await server.close();
    await expect(engine.start(ID, opts)).rejects.toMatchObject({ kind: 'unreachable' });
    server = new TestServer(dir);
    await server.listen();
  });
});

describe('list and inspect', () => {
  it('takes one name per container from Names and skips invalid names', async () => {
    serve('1.43', [
      listEntry('1'.repeat(64), ['/db', '/app/db']),
      listEntry('2'.repeat(64), ['/app/db', '/web']),
      listEntry('3'.repeat(64), ['/Nextcloud']),
      listEntry('4'.repeat(64), ['/nextcloud']),
      listEntry('5'.repeat(64), ['/-bad name']),
      listEntry('6'.repeat(64), ['/app/only-link']),
    ]);
    const engine = engineWith();
    const list = await engine.list();
    expect(list.map((c) => c.name)).toEqual(['db', 'web', 'Nextcloud', 'nextcloud']);
    expect(list[0]).toMatchObject({ image: 'nextcloud:latest', state: 'running', labels: { a: 'b' }, ports: [80],
      mounts: [{ type: 'bind', source: '/mnt/user/appdata/x', destination: '/data', rw: true }] });
  });

  it('keeps the states as Docker names them and skips unknown ones', async () => {
    serve('1.43', [listEntry('1'.repeat(64), ['/a'], 'restarting'), listEntry('2'.repeat(64), ['/b'], 'dead'), listEntry('3'.repeat(64), ['/c'], 'strange')]);
    expect((await engineWith().list()).map((c) => c.state)).toEqual(['restarting', 'dead']);
  });

  it('describes a container, with the raw text, and answers null on 404', async () => {
    serve('1.43');
    const raw = JSON.stringify({
      Id: ID, Name: '/nextcloud', Mounts: [{ Type: 'volume', Destination: '/v', RW: false }],
      Config: { Image: 'nextcloud:latest', Env: ['A=ub-test-geheim-1'], Cmd: ['run'], Entrypoint: null, Labels: { x: 'y' },
        Healthcheck: { Test: ['CMD', 'true'] }, StopTimeout: 30 },
      State: { Status: 'running', Health: { Status: 'healthy' } },
      HostConfig: { NetworkMode: 'bridge' }, NetworkSettings: { Ports: { '80/tcp': null, '443/tcp': null } },
    });
    server.routes.set(`GET /containers/${ID}/json`, { status: 200, body: raw });
    const engine = engineWith();
    const found = await engine.inspect(ID);
    expect(found?.raw).toBe(raw);
    expect(found?.description).toEqual({
      id: ID, name: 'nextcloud', image: 'nextcloud:latest', state: 'running', labels: { x: 'y' },
      mounts: [{ type: 'volume', source: '', destination: '/v', rw: false }], ports: [80, 443],
      env: ['A=ub-test-geheim-1'], cmd: ['run'], entrypoint: [], hasHealthcheck: true, health: 'healthy',
      networkMode: 'bridge', stopTimeout: 30,
    });
    expect(await engine.inspect('c'.repeat(64))).toBeNull();
  });

  it('never logs a Docker message, only op, kind and status', async () => {
    serve('1.43');
    const engine = engineWith();
    await engine.access();
    server.routes.set('GET /containers/json', { status: 500, body: { message: 'secret words of Docker' } });
    server.routes.set('POST /containers/' + ID + '/start', { status: 500, body: { message: 'more secret words' } });
    await expect(engine.list()).rejects.toMatchObject({ kind: 'refused', status: 500, detail: 'secret words of Docker' });
    await expect(engine.start(ID, { secrets: [], timeoutMs: 1000 })).rejects.toBeInstanceOf(DockerError);
    expect(logs).toEqual(['docker list refused 500', 'docker start refused 500']);
  });
});

describe('descriptionOf', () => {
  const body = {
    Id: 'a'.repeat(64), Name: '/nextcloud', Mounts: [{ Type: 'bind', Source: '/mnt/user/appdata/nextcloud', Destination: '/data', RW: true }],
    Config: {
      Image: 'nextcloud:latest', Env: ['MYSQL_HOST=MariaDB', 'ADMIN_PASSWORD=ub-test-geheim-1'], Cmd: ['apache2-foreground'], Entrypoint: ['/entrypoint.sh'],
      Labels: { 'net.unraid.docker.managed': 'dockerman' },
    },
    State: { Status: 'running' }, HostConfig: { NetworkMode: 'container:abc' }, NetworkSettings: { Ports: { '80/tcp': null, '443/tcp': null } },
  };

  it('descriptionOf reads env, cmd, entrypoint, networkMode, ports, labels from an Engine-API body', () => {
    expect(descriptionOf(body)).toEqual({
      id: 'a'.repeat(64), name: 'nextcloud', image: 'nextcloud:latest', state: 'running', labels: { 'net.unraid.docker.managed': 'dockerman' },
      mounts: [{ type: 'bind', source: '/mnt/user/appdata/nextcloud', destination: '/data', rw: true }], ports: [80, 443],
      env: ['MYSQL_HOST=MariaDB', 'ADMIN_PASSWORD=ub-test-geheim-1'], cmd: ['apache2-foreground'], entrypoint: ['/entrypoint.sh'],
      hasHealthcheck: false, health: 'none', networkMode: 'container:abc', stopTimeout: null,
    });
  });

  it('descriptionOf of a body without Config is bad_answer and names no value', () => {
    const wrong = { ...body, Config: undefined, Env: ['ADMIN_PASSWORD=ub-test-geheim-1'] };
    for (const input of [wrong, null, 'ub-test-geheim-1', { ...body, State: { Status: 'ub-test-geheim-1' } }]) {
      let caught: unknown;
      try {
        descriptionOf(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DockerError);
      expect((caught as DockerError).kind).toBe('bad_answer');
      expect(JSON.stringify([(caught as DockerError).message, (caught as DockerError).detail])).not.toContain('ub-test-geheim-1');
    }
  });
});
