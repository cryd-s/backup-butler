import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_SECRET } from '../docker/demo.ts';
import type { FakeDocker } from '../docker/fake.ts';
import { start } from '../main.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { Scheduler } from '../schedule/scheduler.ts';

// The demo as main.ts builds it, with the real restic: recovery, the example containers, the meta folder.

// The demo's stand-in, as the app made it. With `leaveStopped` its Nextcloud is first stopped with an entry on the crash list,
// as a crash would leave it; every look at the list waits for that.
const made = vi.hoisted(() => ({ fake: null as unknown, leaveStopped: false }));
vi.mock('../docker/demo.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docker/demo.ts')>();
  return {
    ...actual,
    createDemoDocker: (...args: Parameters<typeof actual.createDemoDocker>) => {
      const fake = actual.createDemoDocker(...args);
      made.fake = fake;
      if (made.leaveStopped) {
        const list = fake.list.bind(fake);
        // The entry is there at once (recovery reads the list first); the stop itself takes the stand-in's pause.
        const nextcloud = (fake as unknown as { containers: { id: string; name: string }[] }).containers.find((c) => c.name === 'Nextcloud')!;
        args[1].add({ kind: 'container', unitId: nextcloud.id, name: 'Nextcloud', itemId: null, runId: null, purpose: 'backup' });
        const prepared = fake.stop(nextcloud.id, 10, { secrets: [], timeoutMs: 5000 });
        fake.list = async (signal) => {
          await prepared;
          return list(signal);
        };
      }
      return fake;
    },
  };
});

describe('the demo with Docker', () => {
  let tmp: string;
  let lines: string[];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demo-docker-'));
    lines = [];
    made.fake = null;
    made.leaveStopped = false;
    for (const method of ['log', 'error', 'warn'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const filesBelow = (dir: string): string[] =>
    fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : [];

  async function signedIn(port: number): Promise<{ send: (method: string, url: string, body?: object) => Promise<Response>; read: (url: string) => Promise<any> }> {
    const base = `http://127.0.0.1:${port}`;
    const json = { 'content-type': 'application/json', 'x-ub-request': '1' };
    const account = await fetch(`${base}/api/setup/account`, {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'demo', password: 'langes-passwort-1' }),
    });
    const cookie = account.headers.get('set-cookie')!.split(';', 1)[0]!;
    return {
      send: (method, url, body) => fetch(`${base}${url}`, { method, headers: { ...json, cookie }, body: body === undefined ? undefined : JSON.stringify(body) }),
      read: async (url) => (await fetch(`${base}${url}`, { headers: { cookie } })).json(),
    };
  }

  it('recovery runs before the scheduler and starts a container left on the crash list', { timeout: 120_000 }, async () => {
    made.leaveStopped = true;
    let startedBeforeScheduler: boolean | null = null;
    const original = Scheduler.prototype.start;
    vi.spyOn(Scheduler.prototype, 'start').mockImplementation(function (this: Scheduler) {
      startedBeforeScheduler = (made.fake as FakeDocker).calls.some((call) => call.op === 'start');
      return original.call(this);
    });
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    try {
      expect(startedBeforeScheduler).toBe(true);
      const api = await signedIn(s.port);
      const runs = (await api.read('/api/runs')) as { kind: string; result: string | null }[];
      expect(runs.some((run) => run.kind === 'recovery' && run.result === 'warning')).toBe(true);
      expect((await (made.fake as FakeDocker).list()).find((c) => c.name === 'Nextcloud')?.state).toBe('running');
    } finally {
      await s.close();
    }
  });

  it('a demo backup of Nextcloud stops and starts it and leaves DEMO_SECRET nowhere under the config dir nor in the log', { timeout: 120_000 }, async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    try {
      const api = await signedIn(s.port);
      expect((await api.send('POST', '/api/setup/backup-password', { password: 'mein-backup-passwort' })).status).toBe(201);
      const target = await (await api.send('POST', '/api/targets', { name: 'Lokale Platte', location: path.join(tmp, 'mnt', 'ziel') })).json();
      const source = path.join(tmp, 'mnt', 'user', 'appdata', 'Nextcloud');
      const patched = async (body: object) => api.send('PATCH', '/api/docker/containers/Nextcloud', body);
      expect((await patched({ path: { source, ticked: true } })).status).toBe(200);
      expect((await patched({ targetIds: [target.id], enabled: true })).status).toBe(200);
      const fake = made.fake as FakeDocker;
      const run = await api.send('POST', '/api/runs', { scope: { kind: 'area', area: 'docker' } });
      expect(run.status).toBe(202);
      const { runId } = await run.json();
      let detail: { result: string | null; steps: { code: string }[] } | null = null;
      await vi.waitFor(async () => {
        detail = await api.read(`/api/runs/${runId}`);
        expect(detail!.result).not.toBeNull();
      }, { timeout: 110_000, interval: 100 });
      expect(detail!.result).toBe('ok');
      const ids = new Set((await fake.list()).filter((c) => c.name === 'Nextcloud').map((c) => c.id));
      const ops = fake.calls.filter((call) => ids.has(call.id) && (call.op === 'stop' || call.op === 'start')).map((call) => call.op);
      expect(ops).toEqual(['stop', 'start']);
      expect((await fake.list()).find((c) => c.name === 'Nextcloud')?.state).toBe('running');
      // P15: no secret of the container in the data folder of the app, nor in the log.
      for (const file of filesBelow(path.join(tmp, 'config'))) {
        expect(fs.readFileSync(file).includes(DEMO_SECRET), file).toBe(false);
      }
      expect(lines.join('\n')).not.toContain(DEMO_SECRET);
    } finally {
      await s.close();
    }
  });

  it('the meta root is empty after start and after the run', { timeout: 120_000 }, async () => {
    const left = path.join(tmp, 'shm', 'container', 'Altlast');
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'container.json'), `{"Env":["${DEMO_SECRET}"]}`);
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    try {
      expect(filesBelow(path.join(tmp, 'shm'))).toEqual([]);
      const api = await signedIn(s.port);
      expect((await api.send('POST', '/api/setup/backup-password', { password: 'mein-backup-passwort' })).status).toBe(201);
      const target = await (await api.send('POST', '/api/targets', { name: 'Lokale Platte', location: path.join(tmp, 'mnt', 'ziel') })).json();
      const source = path.join(tmp, 'mnt', 'user', 'appdata', 'MariaDB');
      const patch = (body: object) => api.send('PATCH', '/api/docker/containers/MariaDB', body);
      expect((await patch({ path: { source, ticked: true } })).status).toBe(200);
      expect((await patch({ targetIds: [target.id], enabled: true })).status).toBe(200);
      const { runId } = await (await api.send('POST', '/api/runs', { scope: { kind: 'area', area: 'docker' } })).json();
      await vi.waitFor(async () => expect((await api.read(`/api/runs/${runId}`)).result).not.toBeNull(), { timeout: 110_000, interval: 100 });
      expect(filesBelow(path.join(tmp, 'shm'))).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
